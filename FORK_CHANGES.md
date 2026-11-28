# Fork Changes

This repository is a personal fork of [**`aegithalosss/antigravity-context-monitor`**](https://github.com/aegithalosss/antigravity-context-monitor) (based on upstream `v1.0.3`), originally created by **Aegithalos ([`@aegithalosss`](https://github.com/aegithalosss))**. All original design, concept, and baseline implementation credit belongs to the upstream author and contributors listed in [README.md](./README.md).

本仓库是 [**`aegithalosss/antigravity-context-monitor`**](https://github.com/aegithalosss/antigravity-context-monitor)（基于上游 `v1.0.3`）的个人维护 Fork，原作者为 **Aegithalos（[`@aegithalosss`](https://github.com/aegithalosss)）**。原项目设计与基础实现均归属原作者与上游贡献者。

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
