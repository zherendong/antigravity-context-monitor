import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeUiVersion,
  createSwarmResolver,
  createTranscriptReader,
  DEFAULT_SETTINGS,
  getBrainDir,
  getLegacySettingsPath,
  getSettingsPath,
  loadSettings,
  matchQuotaGroup,
  migrateLegacySettings,
  parseQuotaGroups,
  parseUsage,
  saveSettings,
  stampUiVersion,
  summarizeChildTranscript,
  summarizeSwarm,
  toDisplayPath,
  UI_VERSION_META,
  watchFilesForChange
} from './lib.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

test('matchQuotaGroup handles prefixed, bare, and friendly model names', () => {
  assert.equal(matchQuotaGroup('Gemini 4 Neon (XHigh)'), 'gemini');
  assert.equal(matchQuotaGroup('models/gemini-4-neon-xhigh'), 'gemini');
  assert.equal(matchQuotaGroup('google/gemini-3.8-flash'), 'gemini');
  assert.equal(matchQuotaGroup('Orchestrator'), 'gemini');
  assert.equal(matchQuotaGroup('Gemini 4 Argon'), 'gemini');
  assert.equal(matchQuotaGroup('Claude Opus 5.5 (Medium)'), 'claude');
  assert.equal(matchQuotaGroup('anthropic/claude-sonnet-5-5'), 'claude');
  assert.equal(matchQuotaGroup('openai/gpt-5.2'), 'claude');
  assert.equal(matchQuotaGroup('GPT-5'), 'claude');
  assert.equal(matchQuotaGroup('unknown-custom-model'), null);
  assert.equal(matchQuotaGroup(null), null);
});

test('parseUsage computes delta, cacheHitRate, cacheDropped, and CHECKPOINT compaction state', () => {
  const lines = [
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Neon (Medium).</USER_SETTINGS_CHANGE>'
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 500
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 2000,
      cache_read_tokens: 10000,
      output_tokens: 600
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 15000,
      cache_read_tokens: 0,
      output_tokens: 400
    })
  ];

  // After turn 2: high cache hit, positive delta
  const afterTurn2 = parseUsage(lines.slice(0, 3).join('\n'));
  assert.equal(afterTurn2.modelName, 'Gemini 4 Neon (Medium)');
  assert.equal(afterTurn2.modelGroup, 'gemini');
  assert.equal(afterTurn2.totalUsed, 12600);
  assert.equal(afterTurn2.delta, 2100);
  assert.equal(afterTurn2.turnCount, 2);
  assert.equal(afterTurn2.cacheHitRate, 83.3);
  assert.equal(afterTurn2.cacheDropped, false);
  assert.equal(afterTurn2.compacted, false);
  // The only USER_INPUT is a settings-change notice, not a message the user sent
  assert.equal(afterTurn2.userMessageCount, 0);

  // After turn 3: cache dropped from >0 to 0
  const afterTurn3 = parseUsage(lines.join('\n'));
  assert.equal(afterTurn3.totalUsed, 15400);
  assert.equal(afterTurn3.delta, 2800);
  assert.equal(afterTurn3.cacheHitRate, 0);
  assert.equal(afterTurn3.cacheDropped, true);

  // After CHECKPOINT: compacted flag is true while keeping pre-compaction usage
  const afterCheckpoint = parseUsage([...lines, JSON.stringify({ type: 'CHECKPOINT', content: 'Summary' })].join('\n'));
  assert.equal(afterCheckpoint.compacted, true);
  assert.equal(afterCheckpoint.compactionCount, 1);
  assert.equal(afterCheckpoint.totalUsed, 15400);
  assert.equal(afterCheckpoint.cacheDropped, false);

  // Next PLANNER_RESPONSE after CHECKPOINT clears compacted and records negative delta without false cacheDropped
  const afterRecovery = parseUsage([
    ...lines,
    JSON.stringify({ type: 'CHECKPOINT', content: 'Summary' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 4000,
      cache_read_tokens: 0,
      output_tokens: 300
    })
  ].join('\n'));
  assert.equal(afterRecovery.compacted, false);
  assert.equal(afterRecovery.compactionCount, 1);
  assert.equal(afterRecovery.totalUsed, 4300);
  assert.equal(afterRecovery.delta, -11100);
  assert.equal(afterRecovery.cacheDropped, false);
  assert.deepEqual(afterRecovery.history, [
    { total: 10500, compacted: false },
    { total: 12600, compacted: false },
    { total: 15400, compacted: false },
    { total: 4300, compacted: true }
  ]);
  assert.deepEqual(afterRecovery.sessionTotals, {
    inputTokens: 31000,
    cachedTokens: 10000,
    outputTokens: 1800,
    uncachedTokens: 32800,
    processedTokens: 42800,
    compactionCalls: 0,
    compactionTokens: 0,
    cacheSavingsRate: 24.4
  });
});

test('parseUsage counts user messages and adds CHECKPOINT usage to session totals without changing the context estimate', () => {
  const settingsNotice = '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Carbon (High).</USER_SETTINGS_CHANGE>';
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', content: `${settingsNotice}\nRefactor the parser`, media: [] }),
    // A settings-only notice is not a user message (it also resets usage, so it comes before the first call here)
    JSON.stringify({ type: 'USER_INPUT', content: settingsNotice }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high', input_tokens: 1000, cache_read_tokens: 499000, output_tokens: 2000 }),
    JSON.stringify({ type: 'USER_INPUT', content: '', media: [{ mime_type: 'image/png' }] }),
    // Newer hosts log the compaction call's own usage: it reads the whole pre-compaction context
    JSON.stringify({ type: 'CHECKPOINT', content: 'Summary', input_tokens: 500000, cache_read_tokens: 0, output_tokens: 8000 })
  ];

  const afterCheckpoint = parseUsage(lines.join('\n'));
  assert.equal(afterCheckpoint.userMessageCount, 2);
  assert.equal(afterCheckpoint.turnCount, 1);
  assert.equal(afterCheckpoint.compacted, true);
  assert.equal(afterCheckpoint.totalUsed, 502000);
  assert.deepEqual(afterCheckpoint.sessionTotals, {
    inputTokens: 501000,
    cachedTokens: 499000,
    outputTokens: 10000,
    uncachedTokens: 511000,
    processedTokens: 1010000,
    compactionCalls: 1,
    compactionTokens: 508000,
    cacheSavingsRate: 49.9
  });

  const afterNextCall = parseUsage([
    ...lines,
    JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high', input_tokens: 20000, cache_read_tokens: 0, output_tokens: 500 })
  ].join('\n'));
  assert.equal(afterNextCall.compacted, false);
  assert.equal(afterNextCall.totalUsed, 20500);
  assert.equal(afterNextCall.turnCount, 2);
  assert.equal(afterNextCall.sessionTotals.processedTokens, 1030500);
  assert.deepEqual(afterNextCall.history.at(-1), { total: 20500, compacted: true });
});

test('createTranscriptReader caches unchanged files, reads incrementally across UTF-8 boundaries, and handles truncation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-reader-'));
  try {
    const file = join(dir, 'transcript.jsonl');
    const reader = createTranscriptReader({ chunkBytes: 32 }); // tiny chunk size to exercise multi-chunk & UTF-8 split boundaries

    const line1 = JSON.stringify({
      type: 'USER_INPUT',
      content: '你好世界 <USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Claude Opus 5.5 (Medium).</USER_SETTINGS_CHANGE>'
    }) + '\n';
    const line2 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'claude-opus-5-5-medium',
      input_tokens: 5000,
      cache_read_tokens: 15000,
      output_tokens: 1000,
      content: '中文内容测试 🚀'
    }); // intentionally no trailing newline yet

    writeFileSync(file, line1 + line2, 'utf-8');

    const first = reader.read(file);
    assert.equal(first.cacheHit, false);
    assert.ok(first.bytesRead > 0);
    assert.equal(first.modelName, 'Claude Opus 5.5 (Medium)');
    assert.equal(first.modelGroup, 'claude');
    assert.equal(first.totalUsed, 21000);
    assert.equal(first.cacheHitRate, 75);
    assert.equal(first.turnCount, 1);

    // Second read with no file modification must hit cache and read 0 bytes
    const second = reader.read(file);
    assert.equal(second.cacheHit, true);
    assert.equal(second.bytesRead, 0);
    assert.equal(second.totalUsed, 21000);
    assert.equal(second.turnCount, 1);

    // Append newline + partial line (mid-write)
    const line3 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'claude-opus-5-5-medium',
      input_tokens: 1000,
      cache_read_tokens: 21000,
      output_tokens: 500
    });
    appendFileSync(file, '\n' + line3.slice(0, 25), 'utf-8');

    const partial = reader.read(file);
    assert.equal(partial.cacheHit, false);
    assert.equal(partial.totalUsed, 21000);
    assert.equal(partial.turnCount, 1); // must NOT double-count line2!

    // Finish writing line3
    appendFileSync(file, line3.slice(25) + '\n', 'utf-8');
    const third = reader.read(file);
    assert.equal(third.cacheHit, false);
    assert.equal(third.bytesRead, Buffer.byteLength(line3.slice(25) + '\n'));
    assert.equal(third.totalUsed, 22500);
    assert.equal(third.delta, 1500);
    assert.equal(third.turnCount, 2);
    assert.equal(third.cacheHitRate, 95.5);

    // Truncate / rewrite file with smaller content -> must reset cleanly
    const freshLine = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'models/gemini-4-neon-xhigh',
      input_tokens: 800,
      cache_read_tokens: 200,
      output_tokens: 100
    }) + '\n';
    writeFileSync(file, freshLine, 'utf-8');

    const truncated = reader.read(file);
    assert.equal(truncated.cacheHit, false);
    assert.equal(truncated.modelName, 'models/gemini-4-neon-xhigh');
    assert.equal(truncated.modelGroup, 'gemini');
    assert.equal(truncated.totalUsed, 1100);
    assert.equal(truncated.delta, null);
    assert.equal(truncated.turnCount, 1);

    // Same-size in-place overwrite with newer mtime must re-parse from scratch
    const sameSizeLine = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'models/gemini-4-neon-xhigh',
      input_tokens: 900,
      cache_read_tokens: 100,
      output_tokens: 100
    }) + '\n';
    assert.equal(Buffer.byteLength(sameSizeLine), Buffer.byteLength(freshLine));
    writeFileSync(file, sameSizeLine, 'utf-8');
    // Ensure mtime differs if filesystem timestamp resolution is coarse
    const st = statSync(file);
    utimesSync(file, st.atime, new Date(st.mtimeMs + 2000));
    const overwritten = reader.read(file);
    assert.equal(overwritten.cacheHit, false);
    assert.equal(overwritten.usage.inputTokens, 900);
    assert.equal(overwritten.usage.cachedTokens, 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings persist atomically to disk, merge partial updates, and recover from corrupt JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-settings-'));
  try {
    const settingsFile = join(dir, 'nested', 'context-monitor-settings.json');

    // Missing file returns defaults
    const initial = loadSettings(settingsFile);
    assert.deepEqual(initial, {
      compressLines: { ...DEFAULT_SETTINGS.compressLines },
      autoCompactLines: { ...DEFAULT_SETTINGS.autoCompactLines },
      autoRefresh: true,
      showAllQuotas: false,
      locale: 'zh'
    });

    // Save partial compress line update
    const saved1 = saveSettings({ compressLines: { gemini: 250 } }, settingsFile);
    assert.equal(saved1.persisted, true);
    assert.equal(saved1.settings.compressLines.gemini, 250);
    assert.equal(saved1.settings.compressLines.claude, 100);
    assert.equal(saved1.settings.autoRefresh, true);
    assert.equal(saved1.settings.locale, 'zh');

    // Save boolean flags and locale while preserving existing compress lines and rejecting invalid values
    const saved2 = saveSettings({
      compressLines: { claude: 80, invalid_high: 99999, '../bad': 120 },
      autoRefresh: false,
      showAllQuotas: true,
      locale: 'en'
    }, settingsFile);
    assert.equal(saved2.persisted, true);
    assert.equal(saved2.settings.compressLines.gemini, 250);
    assert.equal(saved2.settings.compressLines.claude, 80);
    assert.equal(saved2.settings.compressLines.invalid_high, undefined);
    assert.equal(saved2.settings.compressLines['../bad'], undefined);
    assert.equal(saved2.settings.autoRefresh, false);
    assert.equal(saved2.settings.showAllQuotas, true);
    assert.equal(saved2.settings.locale, 'en');

    // Invalid locale is ignored and preserves existing value
    const saved3 = saveSettings({ locale: 'fr' }, settingsFile);
    assert.equal(saved3.settings.locale, 'en');

    // Reload from disk matches persisted values
    const reloaded = loadSettings(settingsFile);
    assert.deepEqual(reloaded, saved3.settings);

    // Corrupt file falls back gracefully to defaults
    writeFileSync(settingsFile, '{broken json', 'utf-8');
    const recovered = loadSettings(settingsFile);
    assert.deepEqual(recovered.compressLines, { ...DEFAULT_SETTINGS.compressLines });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings keep per-group auto-compaction lines, allow 0 to turn one off, and drop invalid values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-autolines-'));
  try {
    const settingsFile = join(dir, 'context-monitor-settings.json');
    assert.deepEqual(loadSettings(settingsFile).autoCompactLines, { gemini: 500 });

    const saved1 = saveSettings({
      autoCompactLines: { Gemini: 480, claude: 0, negative: -5, '../x': 300, huge: 99999, flag: true }
    }, settingsFile);
    assert.deepEqual(saved1.settings.autoCompactLines, { gemini: 480, claude: 0 });

    // A later partial update of other keys keeps the auto-compaction lines
    const saved2 = saveSettings({ compressLines: { gemini: 250 } }, settingsFile);
    assert.deepEqual(saved2.settings.autoCompactLines, { gemini: 480, claude: 0 });

    // Compress lines reject 0 and non-numeric values, and accept numeric strings
    const saved3 = saveSettings({ compressLines: { gemini: 0, default: true, claude: '120' } }, settingsFile);
    assert.equal(saved3.settings.compressLines.gemini, 250);
    assert.equal(saved3.settings.compressLines.default, 100);
    assert.equal(saved3.settings.compressLines.claude, 120);

    assert.deepEqual(loadSettings(settingsFile), saved3.settings);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings live in the sidecar data directory, and a legacy settings file is moved there once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-settings-path-'));
  try {
    assert.equal(getSettingsPath({ CONTEXT_MONITOR_SETTINGS_PATH: join(dir, 'custom.json') }), join(dir, 'custom.json'));
    assert.equal(getSettingsPath({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(dir, 'data') }), join(dir, 'data', 'settings.json'));
    assert.equal(
      getSettingsPath({}),
      join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'context-monitor', 'context-monitor', 'data', 'settings.json')
    );
    assert.equal(getLegacySettingsPath(), join(homedir(), '.gemini', 'config', 'context-monitor-settings.json'));

    const legacy = join(dir, 'config', 'context-monitor-settings.json');
    const target = join(dir, 'data', 'settings.json');
    assert.equal(migrateLegacySettings(target, legacy), 'skipped');

    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ compressLines: { gemini: 250 }, locale: 'en' }));
    assert.equal(migrateLegacySettings(target, legacy), 'moved');
    assert.equal(existsSync(legacy), false);
    assert.equal(loadSettings(target).compressLines.gemini, 250);
    assert.equal(loadSettings(target).locale, 'en');

    // A file already at the new path wins, and a legacy file that shows up later is left alone.
    writeFileSync(legacy, JSON.stringify({ locale: 'zh' }));
    assert.equal(migrateLegacySettings(target, legacy), 'skipped');
    assert.equal(loadSettings(target).locale, 'en');
    assert.equal(existsSync(legacy), true);
    assert.equal(migrateLegacySettings(legacy, legacy), 'skipped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('toDisplayPath shortens paths under the home directory only', () => {
  const home = join(tmpdir(), 'home-user');
  assert.equal(toDisplayPath(join(home, '.gemini', 'x.json'), home), `~${sep}.gemini${sep}x.json`);
  assert.equal(toDisplayPath(`${home}2${sep}x.json`, home), `${home}2${sep}x.json`);
  assert.equal(toDisplayPath(join(tmpdir(), 'other', 'x.json'), home), join(tmpdir(), 'other', 'x.json'));
});

test('the UI version follows index.html and the server start id, and the served page carries it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-ui-version-'));
  try {
    const file = join(dir, 'index.html');
    writeFileSync(file, 'one');
    const first = computeUiVersion(file, 'boot1');
    assert.equal(computeUiVersion(file, 'boot1'), first);
    assert.notEqual(computeUiVersion(file, 'boot2'), first);
    writeFileSync(file, 'one, edited');
    assert.notEqual(computeUiVersion(file, 'boot1'), first);
    assert.equal(computeUiVersion(join(dir, 'missing.html'), 'boot1'), 'boot1');

    const html = readFileSync(join(__dirname, 'index.html'), 'utf-8');
    assert.equal(html.split(UI_VERSION_META).length - 1, 1, 'index.html must carry the version tag exactly once');
    const stamped = stampUiVersion(html, 'abc-1-2');
    assert.ok(stamped.includes('<meta name="context-monitor-ui-version" content="abc-1-2">'));
    assert.ok(!stamped.includes(UI_VERSION_META));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watchFilesForChange reports a content change once and ignores rewrites with the same bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-watch-'));
  const calls = [];
  let stop = () => {};
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  try {
    writeFileSync(join(dir, 'server.mjs'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'lib.mjs'), 'export const b = 1;\n');
    let reportChange;
    const changed = new Promise(res => { reportChange = res; });
    stop = watchFilesForChange(dir, ['server.mjs', 'lib.mjs'], names => {
      calls.push(names);
      reportChange(names);
    }, { debounceMs: 50 });

    writeFileSync(join(dir, 'server.mjs'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'notes.txt'), 'not watched');
    await sleep(400);
    assert.equal(calls.length, 0);

    writeFileSync(join(dir, 'lib.mjs'), 'export const b = 2;\n');
    const names = await Promise.race([changed, sleep(5000).then(() => { throw new Error('no change reported'); })]);
    assert.deepEqual(names, ['lib.mjs']);

    writeFileSync(join(dir, 'server.mjs'), 'export const a = 2;\n');
    await sleep(400);
    assert.equal(calls.length, 1, 'reports only the first change');
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('index.html line defaults mirror DEFAULT_SETTINGS', () => {
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8');
  const literal = name => {
    const match = html.match(new RegExp(`const ${name} = (\\{[^}]*\\});`));
    assert.ok(match, `Expected ${name} in index.html`);
    return new Function(`return ${match[1]}`)();
  };
  assert.deepEqual(literal('GROUP_DEFAULT_LINE_K'), { ...DEFAULT_SETTINGS.compressLines });
  assert.deepEqual(literal('GROUP_DEFAULT_AUTO_LINE_K'), { ...DEFAULT_SETTINGS.autoCompactLines });
});

test('parseQuotaGroups preserves known pools, includes future groups, and floors floating-point percentages cleanly', () => {
  const parsed = parseQuotaGroups([
    {
      displayName: 'Gemini Models',
      buckets: [
        { bucketId: 'weekly', displayName: 'Weekly Limit', remainingFraction: 0.2999999999, description: 'Refreshes in 3d 4h.' },
        { bucketId: '5h', displayName: 'Five Hour Limit', remainingFraction: 0.879, description: 'Refreshes in 2h 10m.' }
      ]
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { bucketId: 'weekly', displayName: 'Weekly Limit', remainingFraction: 0.145, description: 'Refreshes in 5d.' },
        { bucketId: 'five_hour', displayName: '5h Limit', remainingFraction: 0.42, resetTime: '2026-11-28T00:00:00Z' }
      ]
    },
    {
      displayName: 'Experimental Compute',
      buckets: [
        { bucketId: 'daily', displayName: 'Daily Limit', remainingFraction: 0.65, description: 'Refreshes in 12h.' }
      ]
    }
  ]);

  assert.equal(parsed.gemini.weekly.pct, 30);
  assert.equal(parsed.gemini.weekly.refresh, 'Refreshes in 3d 4h');
  assert.equal(parsed.gemini.weekly.refreshIn, '3d 4h');
  assert.equal(parsed.gemini.fiveHour.pct, 87);
  assert.equal(parsed.claude.weekly.pct, 14);
  assert.equal(parsed.claude.fiveHour.pct, 42);
  assert.equal(parsed.claude.fiveHour.refresh, 'Reset scheduled');
  assert.equal(parsed.claude.fiveHour.hasResetTime, true);
  assert.equal(parsed.groups.length, 3);
  assert.deepEqual(parsed.groups.map(g => g.id), ['gemini', 'claude', 'group-experimental-compute']);
  assert.equal(parsed.groups[2].weekly.pct, 65);
  assert.equal(parseQuotaGroups(null), null);
});

test('index.html has valid JavaScript syntax and all static DOM ID references exist', () => {
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline <script> block in index.html');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const markup = html.slice(0, html.indexOf('<script>'));
  const ids = new Set([...markup.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const refs = [...scriptMatch[1].matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.ok(ids.has(ref), `Missing DOM id="${ref}" in index.html`);
  }
});

test('getBrainDir resolves <appData>/brain from sidecar ANTIGRAVITY_EXECUTABLE_DATA_DIR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-brain-'));
  try {
    const sidecarData = join(dir, 'sidecar_data', 'context-monitor', 'context-monitor', 'data');
    assert.equal(
      getBrainDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: sidecarData }),
      resolve(dir, 'brain')
    );

    const directAppData = join(dir, 'direct-app');
    mkdirSync(join(directAppData, 'brain'), { recursive: true });
    assert.equal(
      getBrainDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: directAppData }),
      resolve(directAppData, 'brain')
    );

    // Non-matching arbitrary dir without brain/ falls back to ~/.gemini/antigravity/brain
    assert.equal(
      getBrainDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(dir, 'unrelated') }),
      resolve(homedir(), '.gemini', 'antigravity', 'brain')
    );
    assert.equal(getBrainDir({}), resolve(homedir(), '.gemini', 'antigravity', 'brain'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseUsage extracts spawned subagents and summarizeChildTranscript reads child usage and error state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-subagents-'));
  try {
    const childId = 'sub-1111-2222';
    const childLogsDir = join(dir, childId, '.system_generated', 'logs');
    mkdirSync(childLogsDir, { recursive: true });
    writeFileSync(join(childLogsDir, 'transcript.jsonl'), [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-flash',
        input_tokens: 4000,
        cache_read_tokens: 12000,
        output_tokens: 500,
        tool_calls: [{ name: 'read_file', args: {} }]
      })
    ].join('\n') + '\n', 'utf-8');

    const parentTranscript = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-medium',
        input_tokens: 1000,
        cache_read_tokens: 20000,
        output_tokens: 300,
        tool_calls: [{
          name: 'invoke_subagent',
          args: { Role: '"Codebase Researcher"', TypeName: '"research"', Model: '"flash"' }
        }]
      }),
      JSON.stringify({
        type: 'GENERIC',
        content: `Created the following subagent:\n{\n  "conversationId":  "${childId}"\n}`
      })
    ].join('\n');

    const parsed = parseUsage(parentTranscript);
    assert.equal(parsed.subagents.length, 1);
    assert.deepEqual(parsed.subagents[0], {
      conversationId: childId,
      role: 'Codebase Researcher',
      typeName: 'research',
      requestedModel: 'flash',
      errored: false
    });

    const reader = createTranscriptReader();
    const summary = summarizeChildTranscript(childId, parsed.subagents[0], reader, dir);
    assert.equal(summary.role, 'Codebase Researcher');
    assert.equal(summary.modelName, 'gemini-4-flash');
    assert.equal(summary.modelGroup, 'gemini');
    assert.equal(summary.totalUsed, 16500);
    assert.equal(summary.turnCount, 1);
    assert.equal(summary.state, 'working');

    const withError = parseUsage(parentTranscript + '\n' + JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: `The subagent Codebase Researcher with id "${childId}" encountered an error: RESOURCE_EXHAUSTED`
    }));
    assert.equal(withError.subagents[0].errored, true);
    const errSummary = summarizeChildTranscript(childId, withError.subagents[0], reader, dir);
    assert.equal(errSummary.state, 'error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createSwarmResolver and summarizeSwarm resolve coordinator and worker views with member statuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-swarm-'));
  try {
    const coordId = 'coord-1000';
    const workerId = 'worker-2000';
    const killedId = 'worker-3000';

    mkdirSync(join(dir, coordId, '.system_generated', 'swarm'), { recursive: true });
    mkdirSync(join(dir, coordId, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(dir, workerId, '.system_generated', 'logs'), { recursive: true });

    writeFileSync(join(dir, coordId, '.system_generated', 'swarm', 'members.json'), JSON.stringify({
      title: 'Refactor Auth',
      members: {
        coordinator: { conversation_id: coordId, role: 'coordinator', model: 'gemini-4-neon-medium', killed: false },
        backend: { conversation_id: workerId, role: 'worker', model: 'gemini-4-flash', killed: false },
        old_helper: { conversation_id: killedId, role: 'worker', model: 'gemini-4-flash', killed: true }
      }
    }), 'utf-8');

    writeFileSync(join(dir, coordId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-medium', input_tokens: 2000, cache_read_tokens: 40000, output_tokens: 300 }) + '\n',
      'utf-8');
    writeFileSync(join(dir, workerId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-flash', input_tokens: 1500, cache_read_tokens: 18000, output_tokens: 400, tool_calls: [{ name: 'edit_file', args: {} }] }) + '\n',
      'utf-8');

    const resolver = createSwarmResolver({ scanTtlMs: 0 });
    const reader = createTranscriptReader();

    // Coordinator lookup
    const fromCoord = resolver.resolve(coordId, dir);
    assert.equal(fromCoord.coordinatorId, coordId);
    assert.equal(fromCoord.title, 'Refactor Auth');
    assert.equal(fromCoord.currentMemberName, 'coordinator');

    // Worker reverse lookup
    const fromWorker = resolver.resolve(workerId, dir);
    assert.equal(fromWorker.coordinatorId, coordId);
    assert.equal(fromWorker.currentMemberName, 'backend');

    const summary = summarizeSwarm(fromWorker, workerId, reader, dir);
    assert.equal(summary.members.length, 3);
    assert.deepEqual(summary.members.map(m => m.name), ['coordinator', 'backend', 'old_helper']);
    assert.equal(summary.members[0].state, 'waiting');
    assert.equal(summary.members[0].totalUsed, 42300);
    assert.equal(summary.members[1].state, 'working');
    assert.equal(summary.members[1].isCurrent, true);
    assert.equal(summary.members[1].totalUsed, 19900);
    assert.equal(summary.members[2].state, 'killed');
    assert.equal(summary.members[2].totalUsed, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


