import { SidecarApp } from 'sidecar_sdk';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import http from 'node:http';
import {
  createTranscriptReader,
  getTranscriptPath,
  loadSettings,
  resolveSessionId,
  saveSettings
} from './lib.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();
const transcriptReader = createTranscriptReader();

app.page('/', () => {
  return readFileSync(join(__dirname, 'index.html'), 'utf-8');
});

function parseBucket(b) {
  if (!b) return null;
  const frac = b.remainingFraction;
  const isValid = typeof frac === 'number' && Number.isFinite(frac) && frac >= 0 && frac <= 1;
  const pct = isValid ? Math.floor(Number((frac * 100).toFixed(6))) : null;
  const match = typeof b.description === 'string' ? b.description.match(/in ([^.]+)/) : null;
  const refreshText = match ? `Refreshes in ${match[1].trim()}` : (b.resetTime ? 'Reset scheduled' : '');
  return {
    pct,
    name: b.displayName || 'Limit Remaining',
    refresh: refreshText
  };
}

function parseLoopbackAddress(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})$/i);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const hostInput = match[1].toLowerCase();
  return {
    hostname: hostInput === '[::1]' ? '::1' : '127.0.0.1',
    port
  };
}

function fetchAllQuotas() {
  const ls = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!ls || !csrf) return Promise.resolve(null);
  const target = parseLoopbackAddress(ls);
  if (!target) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let deadline = null;
    const finish = value => { if (!settled) { settled = true; if (deadline !== null) clearTimeout(deadline); resolve(value); } };
    const abort = () => { try { req?.destroy(); } catch {} finish(null); };
    const payload = JSON.stringify({});
    try {
    req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrf,
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 2500
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(null);
      }
      let data = '';
      res.on('error', () => finish(null));
      res.on('aborted', () => finish(null));
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 1024 * 1024) abort();
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const groups = parsed?.response?.groups;
          if (!Array.isArray(groups)) {
            return finish(null);
          }
          
          const result = {};

          // 1. Gemini Models - Strictly match name, NO groups[0] fallback!
          const geminiGroup = groups.find(g => /Gemini Models/i.test(g.displayName));
          if (geminiGroup) {
            result.gemini = {
              title: 'Gemini Models',
              weekly: parseBucket(geminiGroup.buckets?.find(b => /weekly/i.test(b.bucketId || b.displayName))),
              fiveHour: parseBucket(geminiGroup.buckets?.find(b => /5h|five/i.test(b.bucketId || b.displayName)))
            };
          }

          // 2. Gemini 4 Argon
          const argonGroup = groups.find(g => /Argon/i.test(g.displayName));
          if (argonGroup) {
            result.argon = {
              title: argonGroup.displayName || 'Gemini 4 Argon',
              weekly: parseBucket(argonGroup.buckets?.find(b => /weekly/i.test(b.bucketId || b.displayName))),
              fiveHour: null
            };
          }

          // 3. Claude and GPT models
          const claudeGroup = groups.find(g => /Claude|GPT/i.test(g.displayName));
          if (claudeGroup) {
            const cWeekly = parseBucket(claudeGroup.buckets?.find(b => /weekly/i.test(b.bucketId || b.displayName)));
            const c5h = parseBucket(claudeGroup.buckets?.find(b => /5h|five/i.test(b.bucketId || b.displayName)));
            result.claude = {
              title: claudeGroup.displayName || 'Claude and GPT models',
              weekly: cWeekly,
              fiveHour: c5h
            };
          }

          finish(result);
        } catch (e) {
          finish(null);
        }
      });
    });

    req.on('error', () => finish(null));
    req.on('timeout', abort);
    deadline = setTimeout(abort, 3000);
    req.write(payload);
    req.end();
    } catch {
      abort();
    }
  });
}

async function getQuotaSummary() {
  const freshQuotas = await fetchAllQuotas();
  return freshQuotas ? { ...freshQuotas, lastFetchSuccess: true } : { lastFetchSuccess: false };
}

function handleStatus(params) {
  const validContainer = params === undefined || (params !== null && typeof params === 'object' && !Array.isArray(params));
  const session = validContainer ? resolveSessionId(params?.conversationId) : { status: 'invalid_id', id: null };
  let contextStatus = session.status;
  let parsed = null;
  if (session.status === 'valid') {
    const path = getTranscriptPath(session.id);
    if (path) {
      try {
        parsed = transcriptReader.read(path);
        contextStatus = parsed.usage ? 'ready' : parsed.awaiting ? 'awaiting_usage' : 'unavailable';
      } catch {
        contextStatus = 'unavailable';
      }
    } else {
      contextStatus = 'unavailable';
    }
  }
  return {
    contextStatus,
    conversationId: session.id,
    modelName: parsed?.modelName ?? null,
    modelGroup: parsed?.modelGroup ?? null,
    totalUsed: parsed?.totalUsed ?? null,
    delta: parsed?.delta ?? null,
    turnCount: parsed?.turnCount ?? 0,
    cacheHitRate: parsed?.cacheHitRate ?? null,
    cacheDropped: parsed?.cacheDropped ?? false,
    compacted: parsed?.compacted ?? false,
    compactionCount: parsed?.compactionCount ?? 0,
    breakdown: parsed?.usage || { inputTokens: null, cachedTokens: null, outputTokens: null }
  };
}

function handleGetSettings() {
  return { settings: loadSettings(), persisted: true };
}

function handlePostSettings(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { settings: loadSettings(), persisted: true };
  }
  const hasPatch = 'compressLines' in params || 'autoRefresh' in params || 'showAllQuotas' in params;
  if (!hasPatch) {
    return { settings: loadSettings(), persisted: true };
  }
  return saveSettings(params);
}

app.api('/api/status', handleStatus, 'POST');
app.api('/api/status', handleStatus, 'GET');
app.api('/api/quotas', getQuotaSummary, 'POST');
app.api('/api/settings', handleGetSettings, 'GET');
app.api('/api/settings', handlePostSettings, 'POST');

await app.run();
