import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, resolve, sep } from 'node:path';

export const READ_CHUNK_BYTES = 256 * 1024;
export const DEFAULT_MAX_CACHE_ENTRIES = 32;
export const MAX_HISTORY_POINTS = 32;
export const MIN_COMPRESS_LINE_K = 1;
export const MAX_COMPRESS_LINE_K = 5000;
export const DEFAULT_SETTINGS = Object.freeze({
  compressLines: Object.freeze({ claude: 100, gemini: 300, default: 100 }),
  // Where Antigravity was observed to auto-compact, in k tokens per model group (0 = no reference line).
  // Gemini 4 conversations compacted at 494k–564k in local logs; no stable point was observed for Claude.
  autoCompactLines: Object.freeze({ gemini: 500 }),
  autoRefresh: true,
  showAllQuotas: false,
  locale: 'zh'
});

export function isValidConversationId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function resolveSessionId(explicitInput) {
  if (explicitInput === undefined || explicitInput === null || explicitInput === '') {
    return { status: 'unbound', id: null };
  }
  return isValidConversationId(explicitInput)
    ? { status: 'valid', id: explicitInput }
    : { status: 'invalid_id', id: null };
}

export function getBrainDir(env = process.env) {
  const customDataDir = typeof env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR === 'string'
    ? env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()
    : '';
  if (customDataDir) {
    // Under Antigravity's sidecar runtime, ANTIGRAVITY_EXECUTABLE_DATA_DIR points to:
    //   <appData>/sidecar_data/<plugin>/<sidecar>/data
    // Walk up to `sidecar_data` to locate <appData>/brain.
    for (let d = resolve(customDataDir); d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        return resolve(dirname(d), 'brain');
      }
    }
    const directBrain = resolve(customDataDir, 'brain');
    if (existsSync(directBrain)) {
      return directBrain;
    }
  }
  return resolve(homedir(), '.gemini', 'antigravity', 'brain');
}

export function getTranscriptPath(validId, brainDirOverride = null) {
  if (!validId || !isValidConversationId(validId)) return null;

  const brainDir = brainDirOverride ? resolve(brainDirOverride) : getBrainDir();
  const targetPath = resolve(brainDir, validId, '.system_generated', 'logs', 'transcript.jsonl');

  if (!targetPath.startsWith(brainDir + sep)) {
    return null;
  }

  if (!existsSync(targetPath)) {
    return null;
  }

  try {
    const realBrainDir = realpathSync(brainDir);
    const realTargetPath = realpathSync(targetPath);
    if (!realTargetPath.startsWith(realBrainDir + sep)) {
      return null;
    }
    return realTargetPath;
  } catch {
    return null;
  }
}

export function modelFromSettings(content) {
  const block = content.match(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/);
  if (!block) return null;
  // Host format: "The user changed setting `Model Selection` from X to Y. No need to ..."
  const sentence = block[1].match(/changed setting\s+`?Model Selection`?\s+from\s+[\s\S]+?\s+to\s+([\s\S]+?)\.(?:\s|$)/i);
  const fromSentence = sentence?.[1]?.trim();
  if (fromSentence && !/^none$/i.test(fromSentence)) return fromSentence;
  const field = block[1].match(/(?:^|[\n,;])\s*model\s*:\s*([^\n,;<]+)/i);
  return field?.[1]?.trim() || null;
}

export function validCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// A USER_INPUT that only carries a <USER_SETTINGS_CHANGE> notice is not a message the user sent.
export function isUserMessage(event) {
  const text = typeof event?.content === 'string'
    ? event.content.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '').trim()
    : '';
  return text.length > 0 || (Array.isArray(event?.media) && event.media.length > 0);
}

function tokenFields(event) {
  const fields = [event.input_tokens, event.cache_read_tokens, event.output_tokens];
  return fields.every(validCount) ? fields : null;
}

function unquoteArg(val) {
  if (typeof val !== 'string') return val == null ? '' : String(val);
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function extractCreatedSubagentId(content) {
  if (typeof content !== 'string' || !content.includes('conversationId')) return null;
  if (!/Created the following subagent/i.test(content)) return null;
  const match = content.match(/"conversationId"\s*:\s*"([a-zA-Z0-9_-]{1,128})"/);
  return match && isValidConversationId(match[1]) ? match[1] : null;
}

// "Claude Opus 5.5 (Medium)" -> "claude-opus-5-5-medium", only used to compare with the response model id.
export function toModelId(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Relaxed model -> quota group matcher (handles prefixed IDs like "models/gemini-4-neon-xhigh" or "anthropic/claude-opus-5-5").
export function matchQuotaGroup(modelName) {
  if (typeof modelName !== 'string' || !modelName.trim()) return null;
  if (/(?:^|[^a-z0-9])(gemini|orchestrator|argon|carbon|neon|hydrogen)(?:[^a-z0-9]|$)/i.test(modelName)) {
    return 'gemini';
  }
  if (/(?:^|[^a-z0-9])(claude|gpt|sonnet|opus|haiku)(?:[^a-z0-9]|$)/i.test(modelName)) {
    return 'claude';
  }
  return null;
}

export function createParserState() {
  return {
    settingName: null,
    responseModel: null,
    usage: null,
    lastValidTotal: null,
    delta: null,
    turnCount: 0,
    userMessageCount: 0,
    hadCacheBefore: false,
    cacheDropped: false,
    awaiting: false,
    compacted: false,
    compactionCount: 0,
    pendingCompactionMark: false,
    history: [],
    cumulative: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, compactionCalls: 0, compactionTokens: 0 },
    pendingSubagents: [],
    subagents: [],
    subagentIds: new Set(),
    lastStepType: null,
    lastStepStatus: null,
    lastPlannerHadTools: false,
    lastPlannerHadSwarmWait: false
  };
}

function cloneParserState(state) {
  return {
    ...state,
    usage: state.usage ? { ...state.usage } : null,
    history: state.history.map(point => ({ ...point })),
    cumulative: { ...state.cumulative },
    pendingSubagents: state.pendingSubagents.map(item => ({ ...item })),
    subagents: state.subagents.map(item => ({ ...item })),
    subagentIds: new Set(state.subagentIds)
  };
}

export function feedTranscriptLine(state, line) {
  if (!line || !line.trim()) return;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!event || typeof event !== 'object') return;

  if (typeof event.type === 'string') {
    state.lastStepType = event.type;
    state.lastStepStatus = typeof event.status === 'string' ? event.status : null;
  }

  if (event.type === 'USER_INPUT') {
    if (isUserMessage(event)) {
      state.userMessageCount += 1;
    }
    const setting = typeof event.content === 'string' ? modelFromSettings(event.content) : null;
    if (setting) {
      state.settingName = setting;
      state.responseModel = null;
      state.usage = null;
      state.awaiting = true;
    }
  } else if (event.type === 'GENERIC') {
    const subId = extractCreatedSubagentId(event.content);
    if (subId && !state.subagentIds.has(subId)) {
      const pending = state.pendingSubagents.shift() || {};
      state.subagentIds.add(subId);
      state.subagents.push({
        conversationId: subId,
        role: pending.role || '',
        typeName: pending.typeName || '',
        requestedModel: pending.requestedModel || '',
        errored: false
      });
    }
  } else if (event.type === 'SYSTEM_MESSAGE' && typeof event.content === 'string') {
    if (state.subagents.length > 0 && /encountered an error|failed to start/i.test(event.content)) {
      for (const sub of state.subagents) {
        if (event.content.includes(sub.conversationId)) {
          sub.errored = true;
        }
      }
    }
  } else if (event.type === 'CHECKPOINT') {
    state.compacted = true;
    state.compactionCount += 1;
    state.pendingCompactionMark = true;
    state.hadCacheBefore = false;
    state.cacheDropped = false;
    // Newer hosts log the compaction call's own usage. It reads the whole pre-compaction context, so it counts
    // toward the session total, but it says nothing about the context size after compaction.
    const fields = tokenFields(event);
    if (fields) {
      state.cumulative.inputTokens += fields[0];
      state.cumulative.cachedTokens += fields[1];
      state.cumulative.outputTokens += fields[2];
      state.cumulative.compactionCalls += 1;
      state.cumulative.compactionTokens += fields[0] + fields[1] + fields[2];
    }
  } else if (event.type === 'PLANNER_RESPONSE') {
    const toolCalls = Array.isArray(event.tool_calls) ? event.tool_calls : [];
    state.lastPlannerHadTools = toolCalls.length > 0;
    state.lastPlannerHadSwarmWait = toolCalls.some(tc => tc?.name === 'swarm_wait');
    for (const tc of toolCalls) {
      if (tc?.name === 'invoke_subagent' && tc.args && typeof tc.args === 'object') {
        state.pendingSubagents.push({
          role: unquoteArg(tc.args.Role),
          typeName: unquoteArg(tc.args.TypeName),
          requestedModel: unquoteArg(tc.args.Model)
        });
      }
    }
    // Older hosts have no model field; then the setting name is kept as before.
    if (typeof event.model === 'string' && event.model.trim()) {
      state.responseModel = event.model.trim();
    }
    const fields = tokenFields(event);
    // All three fields are required; malformed or absent counts are unknown, never zero.
    if (fields) {
      const nextUsage = { inputTokens: fields[0], cachedTokens: fields[1], outputTokens: fields[2] };
      const nextTotal = nextUsage.inputTokens + nextUsage.cachedTokens + nextUsage.outputTokens;
      state.delta = state.lastValidTotal === null ? null : nextTotal - state.lastValidTotal;
      state.lastValidTotal = nextTotal;
      state.turnCount += 1;
      state.cumulative.inputTokens += nextUsage.inputTokens;
      state.cumulative.cachedTokens += nextUsage.cachedTokens;
      state.cumulative.outputTokens += nextUsage.outputTokens;
      state.history.push({ total: nextTotal, compacted: state.pendingCompactionMark });
      if (state.history.length > MAX_HISTORY_POINTS) {
        state.history.shift();
      }
      state.pendingCompactionMark = false;
      state.cacheDropped = nextUsage.cachedTokens === 0 && nextUsage.inputTokens > 0 && state.hadCacheBefore;
      if (nextUsage.cachedTokens > 0) {
        state.hadCacheBefore = true;
      }
      state.usage = nextUsage;
      state.awaiting = false;
      state.compacted = false;
    } else {
      state.usage = null;
      state.awaiting = true;
    }
  }
}

export function finalizeParserState(state) {
  // The response model wins; the readable setting name is shown only when it matches (or no response yet).
  let modelName = state.settingName;
  if (state.responseModel && (!state.settingName || toModelId(state.settingName) !== toModelId(state.responseModel))) {
    modelName = state.responseModel;
  }
  const usage = state.usage ? { ...state.usage } : null;
  const totalUsed = usage ? usage.inputTokens + usage.cachedTokens + usage.outputTokens : null;
  const promptTokens = usage ? usage.inputTokens + usage.cachedTokens : 0;
  const cacheHitRate = usage && promptTokens > 0
    ? Number(((usage.cachedTokens / promptTokens) * 100).toFixed(1))
    : null;
  const cum = state.cumulative;
  const cumPromptTokens = cum.inputTokens + cum.cachedTokens;
  // Every call re-reads the whole context, so cache reads dominate processedTokens in long sessions.
  const sessionTotals = state.turnCount > 0 || cum.compactionCalls > 0 ? {
    inputTokens: cum.inputTokens,
    cachedTokens: cum.cachedTokens,
    outputTokens: cum.outputTokens,
    uncachedTokens: cum.inputTokens + cum.outputTokens,
    processedTokens: cumPromptTokens + cum.outputTokens,
    compactionCalls: cum.compactionCalls,
    compactionTokens: cum.compactionTokens,
    cacheSavingsRate: cumPromptTokens > 0 ? Number(((cum.cachedTokens / cumPromptTokens) * 100).toFixed(1)) : null
  } : null;

  let activityState = 'idle';
  if (state.lastStepType === 'ERROR_MESSAGE' || state.lastStepStatus === 'ERROR') {
    activityState = 'error';
  } else if (state.lastStepType === 'USER_INPUT') {
    activityState = 'working';
  } else if (state.lastStepType === 'PLANNER_RESPONSE') {
    activityState = state.lastPlannerHadTools && !state.lastPlannerHadSwarmWait ? 'working' : 'idle';
  } else if (state.lastStepType === 'GENERIC') {
    activityState = state.lastPlannerHadSwarmWait && state.lastStepStatus === 'DONE' ? 'idle' : 'working';
  }

  return {
    modelName,
    modelGroup: matchQuotaGroup(modelName),
    usage,
    totalUsed,
    delta: usage ? state.delta : null,
    turnCount: state.turnCount,
    userMessageCount: state.userMessageCount,
    cacheHitRate,
    cacheDropped: usage ? state.cacheDropped : false,
    awaiting: state.awaiting,
    compacted: state.compacted,
    compactionCount: state.compactionCount,
    history: state.history.map(point => ({ ...point })),
    sessionTotals,
    subagents: state.subagents.map(item => ({ ...item })),
    activityState
  };
}

export function summarizeChildTranscript(childId, meta, reader, brainDirOverride = null) {
  const path = getTranscriptPath(childId, brainDirOverride);
  let parsed = null;
  if (path) {
    try {
      parsed = reader.read(path);
    } catch {
      parsed = null;
    }
  }
  const fallbackModel = meta?.model || meta?.requestedModel || null;
  const modelName = parsed?.modelName || fallbackModel;
  const modelGroup = parsed?.modelGroup || matchQuotaGroup(modelName);
  let state = 'idle';
  if (meta?.killed) {
    state = 'killed';
  } else if (meta?.errored || parsed?.activityState === 'error') {
    state = 'error';
  } else if (parsed) {
    state = parsed.activityState === 'working' ? 'working' : 'idle';
  } else if (meta?.wakeMode) {
    state = 'idle';
  }
  return {
    conversationId: childId,
    name: meta?.name || '',
    role: meta?.role || '',
    typeName: meta?.typeName || '',
    modelName,
    modelGroup,
    totalUsed: parsed?.totalUsed ?? null,
    turnCount: parsed?.turnCount ?? 0,
    compactionCount: parsed?.compactionCount ?? 0,
    cacheHitRate: parsed?.cacheHitRate ?? null,
    processedTokens: parsed?.sessionTotals?.processedTokens ?? 0,
    state
  };
}

function readSwarmRosterFile(filePath, brainDir) {
  if (!existsSync(filePath)) return null;
  try {
    const realBrainDir = realpathSync(brainDir);
    const realPath = realpathSync(filePath);
    if (!realPath.startsWith(realBrainDir + sep)) return null;
    const raw = JSON.parse(readFileSync(realPath, 'utf-8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const membersObj = raw.members && typeof raw.members === 'object' && !Array.isArray(raw.members)
      ? raw.members
      : {};
    const members = [];
    for (const [name, m] of Object.entries(membersObj)) {
      if (!m || typeof m !== 'object') continue;
      const convId = typeof m.conversation_id === 'string' ? m.conversation_id.trim() : '';
      if (!isValidConversationId(convId)) continue;
      members.push({
        name,
        conversationId: convId,
        role: typeof m.role === 'string' ? m.role.trim() : '',
        model: typeof m.model === 'string' ? m.model.trim() : '',
        killed: Boolean(m.killed),
        wakeMode: typeof m.wake_mode === 'string' ? m.wake_mode.trim() : ''
      });
    }
    return {
      title: typeof raw.title === 'string' ? raw.title.trim() : '',
      members
    };
  } catch {
    return null;
  }
}

export function createSwarmResolver({ scanTtlMs = 3000 } = {}) {
  const scanCache = new Map(); // brainDir -> { builtAt, dirs: string[] }

  function listSwarmCoordinatorDirs(brainDir) {
    const now = Date.now();
    const cached = scanCache.get(brainDir);
    if (cached && now - cached.builtAt < scanTtlMs) return cached.dirs;
    const dirs = [];
    try {
      for (const id of readdirSync(brainDir)) {
        if (!isValidConversationId(id)) continue;
        const rosterPath = resolve(brainDir, id, '.system_generated', 'swarm', 'members.json');
        if (rosterPath.startsWith(brainDir + sep) && existsSync(rosterPath)) {
          dirs.push(id);
        }
      }
    } catch {}
    scanCache.set(brainDir, { builtAt: now, dirs });
    return dirs;
  }

  function resolveSwarm(validId, brainDirOverride = null) {
    if (!validId || !isValidConversationId(validId)) return null;
    const brainDir = brainDirOverride ? resolve(brainDirOverride) : getBrainDir();

    // 1. Coordinator owns <brainDir>/<validId>/.system_generated/swarm/members.json
    const ownRosterPath = resolve(brainDir, validId, '.system_generated', 'swarm', 'members.json');
    if (ownRosterPath.startsWith(brainDir + sep)) {
      const ownRoster = readSwarmRosterFile(ownRosterPath, brainDir);
      if (ownRoster && ownRoster.members.length > 0) {
        const self = ownRoster.members.find(m => m.conversationId === validId);
        return {
          coordinatorId: validId,
          title: ownRoster.title,
          currentMemberName: self?.name || 'coordinator',
          members: ownRoster.members
        };
      }
    }

    // 2. Worker belongs to another conversation's swarm roster
    for (const coordId of listSwarmCoordinatorDirs(brainDir)) {
      if (coordId === validId) continue;
      const rosterPath = resolve(brainDir, coordId, '.system_generated', 'swarm', 'members.json');
      const roster = readSwarmRosterFile(rosterPath, brainDir);
      if (!roster) continue;
      const self = roster.members.find(m => m.conversationId === validId);
      if (self) {
        return {
          coordinatorId: coordId,
          title: roster.title,
          currentMemberName: self.name,
          members: roster.members
        };
      }
    }
    return null;
  }

  return { resolve: resolveSwarm, clear: () => scanCache.clear() };
}

export function summarizeSwarm(swarm, currentConvId, reader, brainDirOverride = null) {
  if (!swarm || !Array.isArray(swarm.members)) return null;
  const roleRank = member => {
    if (member.killed) return 3;
    const r = (member.role || '').toLowerCase();
    if (r === 'coordinator' || member.name === 'coordinator') return 0;
    if (r === 'narrator' || r === 'monitor' || /^(narrator|monitor)(-\d+)?$/i.test(member.name)) return 2;
    return 1;
  };
  const members = swarm.members.map(m => {
    const summary = summarizeChildTranscript(m.conversationId, m, reader, brainDirOverride);
    const state = summary.state === 'idle' ? 'waiting' : summary.state;
    return {
      ...summary,
      name: m.name,
      role: m.role || (m.name === 'coordinator' ? 'coordinator' : 'worker'),
      killed: m.killed,
      isCurrent: m.conversationId === currentConvId,
      state
    };
  });
  members.sort((a, b) => roleRank(a) - roleRank(b) || a.name.localeCompare(b.name));
  return {
    coordinatorId: swarm.coordinatorId,
    title: swarm.title,
    currentMemberName: swarm.currentMemberName,
    members
  };
}

export function parseUsage(content) {
  const state = createParserState();
  for (const line of String(content || '').split('\n')) {
    feedTranscriptLine(state, line);
  }
  return finalizeParserState(state);
}

function consumeBufferIntoState(state, existingRemainder, chunk) {
  const combined = existingRemainder.length > 0 ? Buffer.concat([existingRemainder, chunk]) : chunk;
  let start = 0;
  for (let i = 0; i < combined.length; i++) {
    if (combined[i] === 0x0a) {
      const end = i > start && combined[i - 1] === 0x0d ? i - 1 : i;
      if (end > start) {
        feedTranscriptLine(state, combined.subarray(start, end).toString('utf-8'));
      }
      start = i + 1;
    }
  }
  return start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
}

export function createTranscriptReader({ maxEntries = DEFAULT_MAX_CACHE_ENTRIES, chunkBytes = READ_CHUNK_BYTES } = {}) {
  const cache = new Map();

  function touchCache(key, entry) {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  }

  function snapshot(entry) {
    if (entry.remainder.length === 0) {
      return finalizeParserState(entry.state);
    }
    // Tentatively parse a trailing line without newline without mutating committed parser state.
    const tentative = cloneParserState(entry.state);
    feedTranscriptLine(tentative, entry.remainder.toString('utf-8'));
    return finalizeParserState(tentative);
  }

  function read(filePath) {
    const stat = statSync(filePath);
    let entry = cache.get(filePath);

    const sameFile = entry && entry.ino === stat.ino;
    if (sameFile && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) {
      touchCache(filePath, entry);
      return { ...snapshot(entry), cacheHit: true, bytesRead: 0 };
    }

    let offset = 0;
    let bytesReadTotal = 0;
    if (sameFile && stat.size > entry.size) {
      offset = entry.offset;
    } else {
      entry = {
        ino: stat.ino,
        size: 0,
        mtimeMs: 0,
        offset: 0,
        remainder: Buffer.alloc(0),
        state: createParserState()
      };
    }

    const bytesToRead = stat.size - offset;
    if (bytesToRead > 0) {
      const fd = openSync(filePath, 'r');
      try {
        const readSize = Math.min(chunkBytes, bytesToRead);
        const buf = Buffer.allocUnsafe(readSize);
        let pos = offset;
        while (pos < stat.size) {
          const want = Math.min(buf.length, stat.size - pos);
          const n = readSync(fd, buf, 0, want, pos);
          if (n <= 0) break;
          pos += n;
          bytesReadTotal += n;
          entry.remainder = consumeBufferIntoState(entry.state, entry.remainder, buf.subarray(0, n));
        }
        entry.offset = pos;
      } finally {
        closeSync(fd);
      }
    }

    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
    touchCache(filePath, entry);
    return { ...snapshot(entry), cacheHit: false, bytesRead: bytesReadTotal };
  }

  function clear() {
    cache.clear();
  }

  return { read, clear, get size() { return cache.size; } };
}

// Antigravity gives each sidecar a data/ directory for state that should persist across runs and exposes its path as
// ANTIGRAVITY_EXECUTABLE_DATA_DIR. Outside the sidecar runtime the same directory is assumed under ~/.gemini/antigravity.
export function getSettingsPath(env = process.env) {
  const override = typeof env?.CONTEXT_MONITOR_SETTINGS_PATH === 'string'
    ? env.CONTEXT_MONITOR_SETTINGS_PATH.trim()
    : '';
  if (override) {
    return resolve(override);
  }
  const dataDir = typeof env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR === 'string'
    ? env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()
    : '';
  if (dataDir) {
    return resolve(dataDir, 'settings.json');
  }
  return resolve(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'context-monitor', 'context-monitor', 'data', 'settings.json');
}

// Versions up to 1.0.3-fork.4 kept settings in Antigravity's customization directory.
export function getLegacySettingsPath() {
  return resolve(homedir(), '.gemini', 'config', 'context-monitor-settings.json');
}

// Moves a settings file left at the legacy path to settingsPath, unless settingsPath already exists.
// Returns 'moved', 'skipped' (nothing to move, or the new file exists) or 'failed'.
export function migrateLegacySettings(settingsPath = getSettingsPath(), legacyPath = getLegacySettingsPath()) {
  if (resolve(settingsPath) === resolve(legacyPath) || existsSync(settingsPath) || !existsSync(legacyPath)) {
    return 'skipped';
  }
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    try {
      renameSync(legacyPath, settingsPath);
    } catch {
      // Across volumes rename fails; copy, then remove the old file once the copy is in place.
      writeFileSync(settingsPath, readFileSync(legacyPath));
      unlinkSync(legacyPath);
    }
    return 'moved';
  } catch {
    return 'failed';
  }
}

// Shortens a path under the home directory to ~/..., for showing it in the panel.
export function toDisplayPath(path, home = homedir()) {
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

export function isValidLineK(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= MIN_COMPRESS_LINE_K && value <= MAX_COMPRESS_LINE_K;
}

// Merges a { group: kTokens } map onto validated base values; invalid keys and values are dropped.
function sanitizeLineMap(rawLines, defaults, baseLines, { allowZero = false } = {}) {
  const lines = baseLines && typeof baseLines === 'object' && !Array.isArray(baseLines)
    ? { ...defaults, ...baseLines }
    : { ...defaults };
  if (!rawLines || typeof rawLines !== 'object' || Array.isArray(rawLines)) return lines;
  for (const [key, val] of Object.entries(rawLines)) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(key)) continue;
    const num = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() ? Number(val) : NaN);
    const rounded = Math.round(num);
    if (isValidLineK(rounded) || (allowZero && rounded === 0)) {
      lines[key.toLowerCase()] = rounded;
    }
  }
  return lines;
}

export function sanitizeSettings(raw, base = DEFAULT_SETTINGS) {
  const rawObject = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  const compressLines = sanitizeLineMap(rawObject?.compressLines, DEFAULT_SETTINGS.compressLines, base?.compressLines);
  const autoCompactLines = sanitizeLineMap(
    rawObject?.autoCompactLines,
    DEFAULT_SETTINGS.autoCompactLines,
    base?.autoCompactLines,
    { allowZero: true }
  );

  const autoRefresh = typeof raw?.autoRefresh === 'boolean'
    ? raw.autoRefresh
    : (typeof base?.autoRefresh === 'boolean' ? base.autoRefresh : DEFAULT_SETTINGS.autoRefresh);
  const showAllQuotas = typeof raw?.showAllQuotas === 'boolean'
    ? raw.showAllQuotas
    : (typeof base?.showAllQuotas === 'boolean' ? base.showAllQuotas : DEFAULT_SETTINGS.showAllQuotas);
  const validLocale = value => value === 'zh' || value === 'en';
  const locale = validLocale(raw?.locale)
    ? raw.locale
    : (validLocale(base?.locale) ? base.locale : DEFAULT_SETTINGS.locale);

  return { compressLines, autoCompactLines, autoRefresh, showAllQuotas, locale };
}

export function parseBucket(b) {
  if (!b || typeof b !== 'object') return null;
  const frac = b.remainingFraction;
  const isValid = typeof frac === 'number' && Number.isFinite(frac) && frac >= 0 && frac <= 1;
  const pct = isValid ? Math.floor(Number((frac * 100).toFixed(6))) : null;
  const match = typeof b.description === 'string' ? b.description.match(/in ([^.]+)/) : null;
  const refreshIn = match ? match[1].trim() : null;
  const hasResetTime = Boolean(b.resetTime);
  const refreshText = refreshIn ? `Refreshes in ${refreshIn}` : (hasResetTime ? 'Reset scheduled' : '');
  return {
    pct,
    name: b.displayName || 'Limit Remaining',
    refresh: refreshText,
    refreshIn,
    hasResetTime
  };
}

function classifyQuotaGroupId(displayName, usedIds) {
  const name = typeof displayName === 'string' ? displayName : '';
  if (/Gemini Models/i.test(name) && !usedIds.has('gemini')) return 'gemini';
  if (/Argon/i.test(name) && !usedIds.has('argon')) return 'argon';
  if (/Claude|GPT/i.test(name) && !usedIds.has('claude')) return 'claude';
  const base = toModelId(name) || 'quota';
  let candidate = `group-${base}`;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `group-${base}-${suffix++}`;
  }
  return candidate;
}

export function parseQuotaGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return null;

  const result = {};
  const list = [];
  const usedIds = new Set();

  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    const id = classifyQuotaGroupId(g.displayName, usedIds);
    usedIds.add(id);

    const weeklyBucket = buckets.find(b => /weekly/i.test(b?.bucketId || b?.displayName || ''));
    const fiveHourBucket = id === 'argon'
      ? null
      : buckets.find(b => /5h|five/i.test(b?.bucketId || b?.displayName || ''));

    let weekly = parseBucket(weeklyBucket);
    let fiveHour = parseBucket(fiveHourBucket);
    if (!weekly && !fiveHour && buckets.length > 0) {
      weekly = parseBucket(buckets[0]);
      if (buckets.length > 1) fiveHour = parseBucket(buckets[1]);
    }
    if (!weekly && !fiveHour) continue;

    const title = id === 'gemini'
      ? 'Gemini Models'
      : (g.displayName || (id === 'argon' ? 'Gemini 4 Argon' : id === 'claude' ? 'Claude and GPT models' : 'Model Quota'));

    const normalized = { id, title, weekly, fiveHour };
    list.push(normalized);
    if (id === 'gemini' || id === 'argon' || id === 'claude') {
      result[id] = { title, weekly, fiveHour };
    }
  }

  result.groups = list;
  return result;
}

export function loadSettings(settingsPath = getSettingsPath()) {
  try {
    if (!existsSync(settingsPath)) {
      return sanitizeSettings(null, DEFAULT_SETTINGS);
    }
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    return sanitizeSettings(parsed, DEFAULT_SETTINGS);
  } catch {
    return sanitizeSettings(null, DEFAULT_SETTINGS);
  }
}

export function saveSettings(patch, settingsPath = getSettingsPath()) {
  const current = loadSettings(settingsPath);
  const merged = sanitizeSettings(patch, current);
  const tmpPath = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
    renameSync(tmpPath, settingsPath);
    return { settings: merged, persisted: true };
  } catch {
    try { unlinkSync(tmpPath); } catch {}
    return { settings: merged, persisted: false };
  }
}

// index.html carries this tag; the server fills in the version when it serves the page, and the page compares it with
// the version /api/status reports to notice that it is outdated.
export const UI_VERSION_META = '<meta name="context-monitor-ui-version" content="">';

export function stampUiVersion(html, version) {
  return html.replace(UI_VERSION_META, `<meta name="context-monitor-ui-version" content="${version}">`);
}

// Changes when index.html changes on disk (mtime or size) or when the server process restarts (bootId).
export function computeUiVersion(indexPath, bootId) {
  try {
    const st = statSync(indexPath);
    return `${bootId}-${Math.trunc(st.mtimeMs).toString(36)}-${st.size.toString(36)}`;
  } catch {
    return bootId;
  }
}

// Calls onChange(changedNames) once, after any of the named files in dir differs in content from when watching began.
// Events are debounced because editors save in several steps, and a save that leaves the bytes unchanged is ignored.
// Returns a function that stops watching. Throws if the platform cannot watch dir.
export function watchFilesForChange(dir, names, onChange, { debounceMs = 400 } = {}) {
  const digest = name => {
    try {
      return createHash('sha1').update(readFileSync(resolve(dir, name))).digest('hex');
    } catch {
      return null; // missing for a moment while an editor replaces the file
    }
  };
  const initial = new Map(names.map(name => [name, digest(name)]));
  let timer = null;
  let fired = false;
  const watcher = watch(dir, (eventType, filename) => {
    if (fired || (filename && !initial.has(String(filename)))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const changed = names.filter(name => {
        const now = digest(name);
        return now !== null && now !== initial.get(name);
      });
      if (changed.length > 0) {
        fired = true;
        onChange(changed);
      }
    }, debounceMs);
  });
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

