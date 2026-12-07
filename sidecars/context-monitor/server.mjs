import { SidecarApp } from 'sidecar_sdk';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import http from 'node:http';
import {
  computeUiVersion,
  createSwarmResolver,
  createTranscriptReader,
  getLegacySettingsPath,
  getSettingsPath,
  getTranscriptPath,
  loadSettings,
  migrateLegacySettings,
  parseQuotaGroups,
  resolveSessionId,
  saveSettings,
  stampUiVersion,
  summarizeChildTranscript,
  summarizeSwarm,
  toDisplayPath,
  watchFilesForChange
} from './lib.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();
const transcriptReader = createTranscriptReader();
const swarmResolver = createSwarmResolver();
const INDEX_PATH = join(__dirname, 'index.html');
// Identifies this server process. A restart changes the UI version, so open panels reload against the new code.
const BOOT_ID = Date.now().toString(36);

const settingsMigration = migrateLegacySettings();
if (settingsMigration !== 'skipped') {
  console.log(`[context-monitor] settings ${settingsMigration === 'moved' ? 'moved' : 'could not be moved'} from ${getLegacySettingsPath()} to ${getSettingsPath()}`);
}
// Shown in the panel where it explains how to edit a setting by hand.
const SETTINGS_DISPLAY_PATH = toDisplayPath(getSettingsPath());

app.page('/', () => {
  const version = computeUiVersion(INDEX_PATH, BOOT_ID);
  console.log(`[context-monitor] served panel page (ui ${version})`);
  return stampUiVersion(readFileSync(INDEX_PATH, 'utf-8'), version);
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
  let rootParsed = null;
  if (session.status === 'valid') {
    const path = getTranscriptPath(session.id);
    if (path) {
      try {
        rootParsed = transcriptReader.read(path);
        contextStatus = rootParsed.usage ? 'ready' : rootParsed.awaiting ? 'awaiting_usage' : 'unavailable';
      } catch {
        contextStatus = 'unavailable';
      }
    } else {
      contextStatus = 'unavailable';
    }
  }

  const subagents = rootParsed?.subagents?.length
    ? rootParsed.subagents.map(sub => summarizeChildTranscript(sub.conversationId, sub, transcriptReader))
    : [];

  const rawSwarm = session.status === 'valid' ? swarmResolver.resolve(session.id) : null;
  const swarm = rawSwarm ? summarizeSwarm(rawSwarm, session.id, transcriptReader) : null;

  // Optional drilldown: only allow inspecting a child or swarm member conversation belonging to this bound session.
  const requestedInspect = validContainer && typeof params?.inspectId === 'string' ? params.inspectId : null;
  let inspected = null;
  let activeParsed = rootParsed;
  if (requestedInspect && requestedInspect !== session.id) {
    const matchSub = subagents.find(s => s.conversationId === requestedInspect);
    const matchSwarm = !matchSub && swarm ? swarm.members.find(m => m.conversationId === requestedInspect) : null;
    const match = matchSub || matchSwarm;
    if (match) {
      const childPath = getTranscriptPath(match.conversationId);
      if (childPath) {
        try {
          activeParsed = transcriptReader.read(childPath);
          contextStatus = activeParsed.usage ? 'ready' : activeParsed.awaiting ? 'awaiting_usage' : 'unavailable';
        } catch {
          activeParsed = null;
          contextStatus = 'unavailable';
        }
      } else {
        activeParsed = null;
        contextStatus = 'unavailable';
      }
      inspected = {
        conversationId: match.conversationId,
        kind: matchSub ? 'subagent' : 'swarm',
        label: matchSub
          ? (matchSub.role || matchSub.typeName || matchSub.conversationId.slice(0, 8))
          : (matchSwarm.name || matchSwarm.role || matchSwarm.conversationId.slice(0, 8)),
        state: match.state
      };
    }
  }

  return {
    contextStatus,
    conversationId: session.id,
    inspected,
    modelName: activeParsed?.modelName ?? null,
    modelGroup: activeParsed?.modelGroup ?? null,
    totalUsed: activeParsed?.totalUsed ?? null,
    delta: activeParsed?.delta ?? null,
    turnCount: activeParsed?.turnCount ?? 0,
    userMessageCount: activeParsed?.userMessageCount ?? 0,
    cacheHitRate: activeParsed?.cacheHitRate ?? null,
    cacheDropped: activeParsed?.cacheDropped ?? false,
    compacted: activeParsed?.compacted ?? false,
    compactionCount: activeParsed?.compactionCount ?? 0,
    history: activeParsed?.history ?? [],
    sessionTotals: activeParsed?.sessionTotals ?? null,
    breakdown: activeParsed?.usage || { inputTokens: null, cachedTokens: null, outputTokens: null },
    subagents,
    swarm,
    uiVersion: computeUiVersion(INDEX_PATH, BOOT_ID)
  };
}

function handleGetSettings() {
  return { settings: loadSettings(), persisted: true, settingsPath: SETTINGS_DISPLAY_PATH };
}

function handlePostSettings(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return handleGetSettings();
  }
  const hasPatch = ['compressLines', 'autoCompactLines', 'autoRefresh', 'showAllQuotas', 'locale'].some(key => key in params);
  if (!hasPatch) {
    return handleGetSettings();
  }
  return { ...saveSettings(params), settingsPath: SETTINGS_DISPLAY_PATH };
}

app.api('/api/status', handleStatus, 'POST');
app.api('/api/status', handleStatus, 'GET');
app.api('/api/quotas', getQuotaSummary, 'POST');
app.api('/api/settings', handleGetSettings, 'GET');
app.api('/api/settings', handlePostSettings, 'POST');

// Antigravity restarts this sidecar whenever its process exits (restart_policy "always" in sidecar.json), so exiting
// once the server code changes on disk brings the new code up within a few seconds, without restarting Antigravity.
// index.html needs no restart: it is read on every page load.
try {
  watchFilesForChange(__dirname, ['server.mjs', 'lib.mjs'], changed => {
    console.log(`[context-monitor] ${changed.join(', ')} changed; exiting so Antigravity restarts the sidecar`);
    process.exit(0);
  });
} catch (err) {
  console.log(`[context-monitor] not watching server code for changes: ${err.message}`);
}

await app.run();
