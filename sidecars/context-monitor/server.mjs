import { SidecarApp } from 'sidecar_sdk';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import http from 'node:http';
import {
  createTranscriptReader,
  getTranscriptPath,
  loadSettings,
  parseQuotaGroups,
  resolveSessionId,
  saveSettings
} from './lib.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();
const transcriptReader = createTranscriptReader();

app.page('/', () => {
  return readFileSync(join(__dirname, 'index.html'), 'utf-8');
});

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
          finish(parseQuotaGroups(parsed?.response?.groups));
        } catch {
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
    userMessageCount: parsed?.userMessageCount ?? 0,
    cacheHitRate: parsed?.cacheHitRate ?? null,
    cacheDropped: parsed?.cacheDropped ?? false,
    compacted: parsed?.compacted ?? false,
    compactionCount: parsed?.compactionCount ?? 0,
    history: parsed?.history ?? [],
    sessionTotals: parsed?.sessionTotals ?? null,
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
  const hasPatch = ['compressLines', 'autoCompactLines', 'autoRefresh', 'showAllQuotas', 'locale'].some(key => key in params);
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
