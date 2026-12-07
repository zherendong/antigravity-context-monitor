# Fork Changes

This repository is a personal fork of [**`aegithalosss/antigravity-context-monitor`**](https://github.com/aegithalosss/antigravity-context-monitor) (based on upstream `v1.0.3`), originally created by **Aegithalos ([`@aegithalosss`](https://github.com/aegithalosss))**. All original design, concept, and baseline implementation credit belongs to the upstream author and contributors listed in [README.md](./README.md).

本仓库是 [**`aegithalosss/antigravity-context-monitor`**](https://github.com/aegithalosss/antigravity-context-monitor)（基于上游 `v1.0.3`）的个人维护 Fork，原作者为 **Aegithalos（[`@aegithalosss`](https://github.com/aegithalosss)）**。原项目设计与基础实现均归属原作者与上游贡献者。

---

## `1.0.3-fork.4`

### Improvements / 改进清单

- **Subagents Context Tracking & Drilldown / 子代理上下文追踪与下钻查看**
  - Incrementally detects spawned subagents from `invoke_subagent` tool calls and `GENERIC` creation results in `transcript.jsonl`, showing each subagent's role, model, live status (`working` / `idle` / `error`), token usage, and mini progress bar.
  - Supports clicking any subagent row to inspect its full context breakdown and sparkline, with a one-click `返回主会话` / `Back to main` banner.

- **Native Swarm Support / 原生 Swarm 蜂群成员支持**
  - Resolves local Swarm rosters from `<appData>/brain/<coordinatorConv>/.system_generated/swarm/members.json` (both from the coordinator window and via reverse lookup from any worker window).
  - Displays all Swarm members with role badges (`coordinator` / `worker` / `narrator` / `monitor`), live status (`working` / `waiting` / `killed` / `error`), context bars, and click-to-inspect drilldown.

- **Fixed Quota Position & Scrollable Agent Lists / 配额区位置固定与子代理列表限高**
  - The quota section sits directly below the context breakdown, above the subagent and Swarm lists, so its position no longer depends on how many agents a session spawns.
  - Each agent list shows about five rows and scrolls inside its own box beyond that, with a scrollbar that stays visible. Running subagents are listed first, then the most recently spawned; Swarm members keep their role order. A scrolled list keeps its position across live refreshes.

- **Hot Reload / 代码改动自动生效**
  - The sidecar watches `server.mjs` and `lib.mjs` and exits when their content changes; Antigravity starts it again within a few seconds (`restart_policy: "always"`), so server changes no longer need an Antigravity restart.
  - The server stamps the panel page with a version (`index.html` modification time and size plus the server's start id) and reports the current version in `/api/status`. An open panel that sees a different version reloads itself, once per version; if the reloaded page is still outdated, a banner asks to close and reopen the panel.

- **Settings in the Sidecar Data Directory / 设置文件移到 sidecar 数据目录**
  - Settings are stored in `settings.json` in the data directory Antigravity assigns to the sidecar (`ANTIGRAVITY_EXECUTABLE_DATA_DIR`, by default `~/.gemini/antigravity/sidecar_data/context-monitor/context-monitor/data/`). On startup, an existing `~/.gemini/config/context-monitor-settings.json` is moved there.
  - The `距自动压缩` / `Until auto-compact` tooltip shows the settings file's actual path.

- **Manifest Fields / 插件清单字段**
  - `plugin.json` uses only fields Antigravity reads, since it silently drops unknown top-level fields: the upstream URL moved from `upstream` to `homepage`, `repository` points to this fork, and the `credits` entries are in the README's Credits section, which now also names the fork maintainer.

---

## `1.0.3-fork.3`

### Improvements / 改进清单

- **Auto-Compaction Reference Line / 自动压缩参考线**
  - Adds a red reference for where Antigravity auto-compacts: a dashed line on the sparkline, a red tick on the progress bar, and a `距自动压缩` / `已过自动压缩点` row with a `下一次调用前大概率会自动压缩` hint once the context is past it.
  - The point comes from local transcripts, not official documentation: Gemini 4 conversations were compacted at 494k–564k context, and the next call restarted at 9k–35k. The default is `500`k for the Gemini group and off for other groups (Claude conversations reached 580k without compaction). Change it per model group under `autoCompactLines` in `~/.gemini/config/context-monitor-settings.json` (k tokens; `0` turns a group's line off).

- **Session Total Counts Every Token Read / 累计处理量**
  - Replaces `实耗` (uncached input + output, which roughly equals the current context while caching works) with `累计处理`: input + cache read + output across all model calls. Every call re-reads the whole context, so cache reads dominate this number in long sessions.
  - On newer hosts, `CHECKPOINT` entries carry `input_tokens` / `cache_read_tokens` / `output_tokens` for the compaction call itself. These now count toward the session total (listed separately in the tooltip); the context estimate still waits for the next reply.

- **Messages vs. Model Calls / 区分用户消息与模型调用**
  - The pill reads `N 条消息 · M 次调用` instead of `M 轮`: each `PLANNER_RESPONSE` is one model call, and the agent makes many calls per user message. The sparkline x-axis and the delta pill (`较上次`) use the same wording. A `USER_INPUT` that only carries a `<USER_SETTINGS_CHANGE>` notice is not counted as a message.

- **Consistent Percentages and Bar Scale / 百分比与进度条口径统一**
  - Breakdown percentages are each part's share of the current context, matching the segment proportions; the header and the `距提醒线` row still compare against the alert line.
  - The bar uses one scale for the segments and both reference ticks (amber = alert line, red = auto-compaction point), so the overage past either line stays visible. Sparkline y-axis labels sit at `0`, the two reference lines, and the top of the scale.

- **Other Quota Pools Summary / 其他配额池摘要**
  - While collapsed, the `其他配额池` button shows each pool's weekly and 5-hour remaining percentages, so an alternative pool is visible when the current one runs out.

- **UI/UX Refinements / 交互与视觉细节打磨**
  - Added interactive hover scrubbing on the sparkline (vertical crosshair + per-call token and delta readout).
  - Matched the `距提醒线` / `距自动压缩` legend icons to the amber and red vertical ticks on the progress bar.
  - Decluttered the top header by moving the dark-themed `?` help popover and `EN / 中` toggle to a compact card footer.

- **Fix: Alert Line Group for Argon Models / 修复 Argon 模型的提醒线分组**
  - The alert line and the auto-compaction line are keyed by the model family the sidecar reports (`gemini` / `claude`) instead of the quota pool. Before, a separate Argon quota pool would have moved Argon models off the shared Gemini line (`300`k) to an `argon` key with no default (`100`k).

---

## `1.0.3-fork.2`

### Improvements / 改进清单

- **Chinese / English UI Localization / 中英文界面切换（默认中文）**
  - Localized the full panel UI (header, metrics pills, breakdown rows, quota pool titles, bucket labels, refresh countdowns, and status messages) to Chinese by default, with a one-click `EN / 中` toggle persisted in `~/.gemini/config/context-monitor-settings.json` (`locale`).

- **Context Trend Sparkline & Session Totals / 上下文走势折线图与本会话累计实耗**
  - Added a compact SVG sparkline showing the recent 32 turns of context growth (with dashed alert-line reference and amber markers on post-compaction turns).
  - Surfaced `turnCount` / `compactionCount` pills (`N 轮` / `M×压缩`) and cumulative session uncached burn (`实耗 XXk`, with full input/output/cache breakdown on hover).
  - Moved the two-line estimation explanation into a compact `?` tooltip and clarified the alert-line label (`提醒线` / `alert`) so it is not mistaken for an official model context window.

- **Sidecar `ANTIGRAVITY_EXECUTABLE_DATA_DIR` Fix / 修复 Sidecar 数据目录定位**
  - Fixed `getBrainDir()` to walk up past `sidecar_data` when `ANTIGRAVITY_EXECUTABLE_DATA_DIR` points to `<appData>/sidecar_data/<plugin>/<sidecar>/data`, resolving `<appData>/brain` cleanly on macOS, Linux, and Windows.

---

## `1.0.3-fork.1`

### Improvements / 改进清单

- **Incremental Transcript Reader & Live Auto-Refresh / 增量日志解析与实时自动刷新**
  - Extracted pure backend logic into `sidecars/context-monitor/lib.mjs` with `mtime + size + inode` caching and byte-offset incremental reads (UTF-8 chunk-boundary safe, resets cleanly on truncation or same-size overwrite, supports `ANTIGRAVITY_EXECUTABLE_DATA_DIR`).
  - Added a toggleable `Live / Paused` auto-refresh pill in the header (`2.5s` lightweight check while visible, paused automatically when hidden; quota calls are throttled unless usage/model changes, manually refreshed, or `60s` have elapsed).

- **`CHECKPOINT` Compaction Detection / 压缩后状态识别**
  - Detects `CHECKPOINT` entries after the latest `PLANNER_RESPONSE` and shows a `Compacted · showing pre-compaction context until next reply` banner until the next reply records fresh token counts.

- **Disk-Persisted Settings / 本机 JSON 配置持久化**
  - Persists compress lines and panel preferences (`autoRefresh`, `showAllQuotas`) atomically to `~/.gemini/config/context-monitor-settings.json` via `GET/POST /api/settings` (with `localStorage` fallback), keeping settings intact across restarts and synced across windows.

- **Cache Hit Rate, Turn Delta & Compress Line Warnings / 缓存命中率、单轮增量与压缩线预警**
  - Shows per-turn token delta (`+/- vs prev`) and prompt cache hit rate (`% cache`, highlighting unexpected drops to `0%`).
  - Highlights `>= 80%` (amber) and `>= 100%` (red, switching the bottom row to `Over compress line +XXk`) and normalizes segmented bar widths when usage exceeds the compress line.

- **All Quota Pools & Low-Quota Color Alerts / 查看全部配额池与低电量变色**
  - Keeps the active model's quota pool on top while adding a collapsible `Other quota pools` section (and shows all pools even when the model is unknown or unbound).
  - Colors quota percentages and rings dynamically (`>50%` emerald, `20%–50%` amber, `<20%` red) and relaxes model group matching for prefixed IDs (e.g., `models/gemini-...`, `anthropic/claude-...`, `openai/gpt-...`).

- **Automated Tests / 单元测试**
  - Added `sidecars/context-monitor/lib.test.mjs` covering incremental reading, `CHECKPOINT` handling, settings persistence, quota group parsing, and `index.html` script/DOM verification.

### Additional Notes / 补充说明

- **Run Tests / 运行测试**：
  ```bash
  node --test sidecars/context-monitor/lib.test.mjs
  ```
- **Uninstall Cleanup / 卸载清理**：
  - In addition to removing the plugin folder (`~/.gemini/config/plugins/context-monitor/`), delete `~/.gemini/config/context-monitor-settings.json` if you also want to clear saved fork settings.
