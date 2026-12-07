> **Fork Notice / 分支说明**：This is a fork of [`aegithalosss/antigravity-context-monitor`](https://github.com/aegithalosss/antigravity-context-monitor) (`v1.0.3`) by **Aegithalos (`@aegithalosss`)**. See [**FORK_CHANGES.md**](./FORK_CHANGES.md) for the improvements maintained in this fork.

# Antigravity Context & Quota Monitor v1.0.3

一个用于 Antigravity IDE 的本地侧边栏小工具，用来查看**当前对话窗口的上下文 Token 估算用量**、**自定义的手动压缩提醒线（Compress Line）**，以及**当前模型所属分组的剩余配额（Quota）**。

> **免责声明与分享说明（As-Is）**：
> - **个人自用小工具，按现状分享（As-Is）**：不承诺后续维护、修 Bug 或跟进宿主新版本适配。代码非常短（核心只有 `server.mjs` 和 `index.html` 两个文件），**想改随便改，完全自由修改自用**。
> - 本插件为社区自制工具，与 Google 或 Anthropic 无官方关联。以下说明均基于当前版本的插件源码与实际验证结果撰写。

---

| Cache Read 占比较高的示例（Gemini 4 Argon，默认 100k 线） | Input 占比较高的示例（Gemini 3.8 Flash，默认 300k 线） |
| :---: | :---: |
| ![Cache Read 占比较高的示例](./01purple-Argon-context.png) | ![Input 占比较高的示例](./02blue-gemini-context.png) |

## 中文说明

### 1. 数据来源（它显示什么、从哪读）

1. **当前模型名称**：
   - 从当前对话记录文件 `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl` 中，结合最后一条 `PLANNER_RESPONSE` 里的 `model` 字段与 `USER_INPUT` 里的 `<USER_SETTINGS_CHANGE>` 模型切换记录（匹配 `changed setting Model Selection from X to Y.` 或备用 `model:` 字段）来识别当前模型：以实际回复里的 `model` 为准，当它与设置切换名一致（或尚未产生回复、旧版宿主不含 `model` 字段）时优先展示更易读的设置名称。
   - 当前识别到的模型名现在显示在 token 数上方。
2. **上下文 Token 数**：
   - 从同一个 `transcript.jsonl` 文件中，读取最后一条模型回复（`PLANNER_RESPONSE`）的三个字段：
     - `input_tokens`（Input / 蓝色输入）
     - `cache_read_tokens`（Cache Read / 紫色缓存读取）
     - `output_tokens`（Last Output / 橙色上次输出）
   - **蓝色 Input 与紫色 Cache Read 的变化观察（作者实测观察与推测，非官方文档结论，仅供参考）**：在日常测试中观察到，平时给 Agent 新发的消息（或首次开口、压缩后的首轮对话）会记录在蓝色的 `Input` 中；当 Agent 回复后，下一轮对话时之前的历史消息通常会转为紫色的 `Cache Read`。从实测配额掉速来看，紫色缓存保持有效时持续对话似乎更省配额；而长时间闲置或中途修改 `GEMINI.md` 全局规则后，曾观察到下一轮紫色缓存归零、历史内容重新计入蓝色 `Input` 的现象。
   - **压缩后刷新说明（基于宿主日志观察）**：较新的宿主会在 `CHECKPOINT` 总结记录里写入这三个字段，但它们是压缩调用本身的用量（读的是压缩前的整个上下文），不代表压缩后的上下文大小。因此面板只把它们计入「累计处理」，上下文估算仍等下一条模型回复写入用量后再更新。部分 `CHECKPOINT` 记录不带这些字段。
   - **缺一不可**：三项数字只要缺任何一项或格式不合法，面板都会直接显示等待/不可用状态，**绝不用 `0` 充数**。
3. **剩余配额（Quota）**：
   - 上下文明细下方的绿色圆环区域**直接同步显示 Antigravity 官方本机接口的数据**（通过宿主注入本机进程的环境变量 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`，向本机 Language Server 接口 `/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary` 发起本地请求，并在消除浮点尾数误差后对百分比向下取整，以对齐实测观察到的官方菜单显示）。
   - 根据当前窗口识别出的模型名，自动展示对应分组的配额（Antigravity 更新后，Argon 不再有单独额度）：
     - **Gemini Models**（Weekly / Five Hour，所有 Gemini 模型含 Argon、Carbon、Neon、Hydrogen、Orchestrator 均走此额度）
     - **Claude and GPT models**（Weekly / Five Hour，Claude 各版本与 GPT 共用该配额池）

### 2. 关于“压缩线（Compress Line）”——这不是官方上限！

- Antigravity 官方目前没有公布各模型的真实上下文上限和自动压缩触发点。面板上的自动压缩参考线来自本机日志观察（见下文），不是官方数据。
- 面板右上角的 `of line [ 100 ] k` 是**你自己设定的手动压缩提醒线**（单位为 `k` tokens，可输入范围 `1–5000`）。
- 初始默认值按额度分组自动设定：**所有 Gemini 模型（含 Argon、Carbon、Orchestrator 等）统一默认 `300`k**、**Claude / GPT 默认 `100`k**。
- 压缩线按**同一组额度共用一条**，由当前 fork 持久化保存到本机设置文件（位置见下方「设置文件位置」，同时保留 `localStorage` 与内存回退）：在一个 Gemini 窗口修改后，所有 Gemini 模型都会同步更新，重启后依然保留；Claude 和 GPT 共用另一条。标题里的百分比和 `距提醒线`（距离提醒线剩余量）相对于这条线计算；明细里的百分比是各部分占当前上下文的比例。
- **自动压缩参考线（fork 新增，基于本机日志观察）**：本机日志里，Gemini 4 系列会话在上下文达到 494k–564k 时被 Antigravity 自动压缩，压缩后下一次调用从 9k–35k 重新开始。因此 Gemini 组默认在 `500`k 画一条红色参考线（折线图虚线、进度条刻度和 `距自动压缩` 一行），超过后提示下一次调用前大概率会自动压缩。Claude 会话在日志里到过 580k 也没有压缩，所以 Claude 组默认不显示。可在设置文件的 `autoCompactLines` 里按模型组修改（单位 k tokens），设为 `0` 关闭。
- **设置文件位置**：`~/.gemini/antigravity/sidecar_data/context-monitor/context-monitor/data/settings.json`，即 Antigravity 分配给本插件 sidecar 的数据目录（环境变量 `ANTIGRAVITY_EXECUTABLE_DATA_DIR`），面板上 `距自动压缩` 一行的悬停提示会显示本机的实际路径。旧版本把设置放在 `~/.gemini/config/context-monitor-settings.json`，新版启动时会自动搬到新位置。
- **作者个人样本观察（仅供参考，非官方结论或额度保证）**：
  - 在个人使用样本中观察到，上下文越大，单次回复（尤其是带多步工具调用往返）消耗的配额往往越多。
  - **作者本人日常习惯**：**Argon 和 Claude 通常在 `100k` 以内手动压缩**（在作者个人的少量测试样本中，Claude 在 `60k` 左右时曾观察到单次回复消耗在周额度的 `1%` 以内，但实际消耗受具体任务与工具调用影响，不做保证）；**Gemini 3.8 在作者实测中观察到会在 `250k` 左右触发自动压缩**（默认提醒线设为 `300k`，如希望在之前收到提醒可自行调小）。

### 3. 已知局限（使用前必看）

1. **配额显示可能延迟更新**：
   - 面板展示本机接口返回的配额。作者曾观察到，停止对话时显示剩余 `5%`，稍后刷新变为 `0%`；具体扣减时点和原因未独立核实。请将百分比作为参考，避免依赖最后几个百分点安排任务。
2. **实时自动刷新（可一键暂停）**：
   - 当前 fork 默认在面板可见时开启 **Live / 实时** 轻量增量刷新（每 `2.5s` 检查一次文件 `mtime + size + inode`，文件未变时不读取磁盘；面板隐藏时自动暂停，可点击顶部 `实时 / 暂停` 按钮切换）。配额接口仍按需/节流刷新（默认 `60s` 缓存，或用量/模型变化及手动点击刷新时更新）。
3. **部分情况可能显示 `Unknown model`**：
   - 仅当对话日志既没有 `<USER_SETTINGS_CHANGE>` 记录（或该行因过长被截断），同时 `PLANNER_RESPONSE` 中也不包含 `model` 字段（例如旧版宿主或尚无模型回复）时，插件才无法识别模型名及对应的配额分组。
4. **随 Antigravity 更新可能失效**：
   - 插件强依赖当前宿主日志的文件路径、`transcript.jsonl` 的文本格式以及本机 `RetrieveUserQuotaSummary` 接口。宿主软件更新后如果调整了上述格式，插件可能会失效。

### 4. 目录结构、安装、打开与卸载

- **实测环境**：已在 Windows 与 macOS 平台的 Antigravity 环境中验证；Linux 环境路径结构相同，按需参考。
- **手工安装步骤**：
  1. 下载或克隆本仓库 `antigravity-context-monitor`。
  2. 将仓库文件夹重命名（或软链 / 复制其内部文件）为 **`context-monitor`**，放置到宿主的插件目录下（请确保 `plugin.json` 直接位于 `context-monitor/` 根目录，不要多套一层父文件夹）：
     - Windows（已验证）：`C:\Users\<用户名>\.gemini\config\plugins\context-monitor\`
     - macOS（已验证）/ Linux：`~/.gemini/config/plugins/context-monitor/`
  3. 放置后的目录结构如下：

```text
context-monitor/
├── LICENSE
├── README.md
├── FORK_CHANGES.md
├── plugin.json
├── 01purple-Argon-context.png
├── 02blue-gemini-context.png
├── 03how-to-use.png
└── sidecars/
    └── context-monitor/
        ├── sidecar.json
        ├── server.mjs
        ├── lib.mjs
        ├── lib.test.mjs
        └── index.html
```

- **启用与打开面板**：
  1. 放入目录后，**重启 Antigravity**。
  2. 按下图标记的 `1 -> 2 -> 3` 顺序打开侧边栏面板：点击右上角 **① 面板菜单按钮** ➔ 选择 **② `Extensions`** ➔ 点击 **③ `Context Monitor`**（图中右上角同时标出了手动刷新按钮与自定义压缩线输入框）：

![打开 Context Monitor 面板步骤](./03how-to-use.png)

- **代码改动自动生效（热更新）**：适合把插件目录软链到克隆下来的仓库来开发，改完不用重启 Antigravity：
  - 改 `server.mjs` 或 `lib.mjs`：sidecar 发现代码内容变了会自行退出，Antigravity 在几秒内用新代码把它重新启动。
  - 改 `index.html`：已打开的面板发现版本变化后会自动刷新；如果刷新后仍是旧页面，面板顶部会提示关闭并重新打开面板。
  - 改 `sidecar.json`：Antigravity 自己会重启 sidecar（只改文件修改时间不会触发）。
  - 运行日志在 `~/.gemini/antigravity/sidecar_data/context-monitor/context-monitor/logs/sidecar.log`。
- **卸载与残留说明**：
  - **卸载顺序**：请**先退出 Antigravity**，再删除本插件的 `context-monitor` 目录，然后重新打开 Antigravity（避免后台服务仍在运行或文件被占用）。
  - **残留说明**：Antigravity 会为本插件保留 `~/.gemini/antigravity/sidecar_data/context-monitor/` 目录，面板设置（`data/settings.json`）和运行日志（`logs/`）都在里面，如需清理请一并删除；宿主的 `localStorage` 中也可能残留回退键（`compressLineK:group:<group>`、`contextMonitor:locale`）或运行日志/缓存。

### 5. 隐私与安全边界

- **当前会话日志的本地读取**：插件根据面板绑定的会话 ID，在本地读取对应的 `transcript.jsonl` 日志。日志可能包含聊天正文；插件会在内存中解析日志，只向面板返回模型名称、Token 用量及读取状态，不展示或上传聊天正文。缺少有效会话绑定时，不扫描其他会话寻找替代数据。
- **本机回环请求限制**：插件页面不加载外部网络资源；配额请求仅允许访问本机回环地址，CSRF Token 仅随该本地请求发送，不写入日志，也不传给前端页面。

### 6. 致谢（Credits）

- **设计参考**: Claude Code (Anthropic)
- **项目负责人**: Aegithalos
- **执行程序员**: Gemini (3.8 Flash, 4 Argon) & Claude (Sonnet 5.5, Opus 5.5)
- **初版代码审计**: ChatGPT Astra, Sol 6.1
- **后续版本审计及代笔**: 1.0.3 开始为 Gemini 4 Neon，之前为 Argon
- **Fork 维护**: zherendong

### 7. 纪念

本项目最初是为了更好地和Gemini 4 Argon一起工作而制作的。但...她在11月30日即将离开。
我会记得你这个硅基朋友的。

---

## English Guide

An unofficial, local side-panel plugin for Antigravity IDE that displays **estimated context token usage for the current window**, a **user-defined manual compress line**, and **remaining quota for the active model group**.

> **Shared As-Is (Feel Free to Modify)**:
> This is a personal utility shared **as-is**, with no promise of active maintenance, bug fixes, or future host-update compatibility. The entire codebase is just two short files (`server.mjs` and `index.html`) — feel free to fork, tweak, and customize it however you like.

### 1. Where the Data Comes From

1. **Model Name**:
   - Resolved from `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl` using both the `model` field on the latest `PLANNER_RESPONSE` and the latest `<USER_SETTINGS_CHANGE>` block inside `USER_INPUT`: the response `model` takes precedence, while the readable setting name is shown when it matches (or when no response / `model` field is present on older hosts).
   - The detected model name is now displayed above the token count.
2. **Context Token Counts**:
   - Extracted from the latest `PLANNER_RESPONSE` entry in the same `transcript.jsonl`, requiring all three fields: `input_tokens` (blue), `cache_read_tokens` (purple), and `output_tokens` (orange). If any field is missing or invalid, the panel reports the usage as unavailable rather than substituting `0`.
   - **Blue `Input` vs. Purple `Cache Read` (Author's Live Observation & Inference — for reference only, not official documentation)**: In live testing, new messages sent to the agent (or the first turn after starting/compacting a session) appear as blue `Input`, while prior history typically shifts into purple `Cache Read` on subsequent turns. Based on observed quota consumption, continuing a conversation while purple cache remains active appears to use less quota, whereas extended idle time or mid-conversation edits to `GEMINI.md` have been observed to reset `Cache Read` to `0` and recount history under blue `Input`.
   - **Post-Compaction Refresh (based on observed host logs)**: Newer hosts write the three token fields on `CHECKPOINT` entries, but they describe the compaction call itself (which reads the whole pre-compaction context), not the context size after compaction. The panel adds them to the session total and keeps the context estimate until the next model response records fresh usage. Some `CHECKPOINT` entries carry no token fields.
3. **Remaining Quota**:
   - The green ring section directly mirrors the official quota data returned by the host's local Language Server endpoint (`/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, queried via `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`, with percentages floored to integers after floating-point rounding correction to align with observed native UI display) and grouped into **Gemini Models** and **Claude and GPT models** (after the Antigravity update, Argon no longer has a separate quota — all Gemini models, including Argon, Carbon, Neon, Hydrogen, and Orchestrator, share the **Gemini Models** quota).

### 2. About the "Compress Line" (Not an Official Limit)

- Antigravity does not publish official context window limits or auto-compaction thresholds per model. The auto-compaction reference line comes from local log observations (see below), not official data.
- The `of line [ 100 ] k` input in the top-right corner is **your own custom threshold** (in `k` tokens, range `1–5000`), with quota-group defaults (**`300`k for all Gemini models**, **`100`k for Claude/GPT**). The compress line is shared per quota group and saved in this fork's settings file (see "Settings File Location" below), with `localStorage` and in-memory fallbacks: changing it in one Gemini window updates it for all Gemini models and survives restarts, while Claude and GPT share their own line.
- The header percentage and `Until alert line` are calculated relative to your custom threshold as a personal reminder for when to run `/compact`; breakdown percentages are each part's share of the current context.
- **Auto-Compaction Reference Line (fork addition, based on local logs)**: In local transcripts, Gemini 4 conversations were auto-compacted by Antigravity at 494k–564k context, and the next call restarted at 9k–35k. The Gemini group therefore shows a red reference at `500`k by default (dashed sparkline line, progress-bar tick, and an `Until auto-compact` row), with a hint once the context is past it. Claude conversations reached 580k without compaction, so that group has no line by default. Change it per model group under `autoCompactLines` in the settings file (k tokens; `0` turns it off).
- **Settings File Location**: `~/.gemini/antigravity/sidecar_data/context-monitor/context-monitor/data/settings.json`, the data directory Antigravity assigns to this plugin's sidecar (environment variable `ANTIGRAVITY_EXECUTABLE_DATA_DIR`); the tooltip on the panel's `Until auto-compact` row shows the actual path on your machine. Earlier versions kept settings in `~/.gemini/config/context-monitor-settings.json`; the new version moves that file on startup.
- **Author's Personal Sample Observations (for reference only, not official limits or guarantees)**: In the author's own usage samples, larger contexts (especially with multi-step tool calls) generally correlated with higher quota drain. The author personally compacts **Gemini 4 Argon and Claude within `100k`** (or around `60k` on Claude, where single-turn drain in a few personal samples was observed within ~1% of weekly quota, though actual usage varies by task). **Gemini 3.8 was observed auto-compacting around `250k`** in the author's live tests.

### 3. Known Limitations

1. **Quota Displays May Update With a Delay**: The panel shows quota returned by the host's local endpoint. The author observed `5%` remaining when stopping a conversation, followed by `0%` on a later refresh; the timing and cause of the deduction were not independently verified. Treat the percentage as a reference rather than a guaranteed real-time balance.
2. **No Background Polling**: Data refreshes only when the panel loads, regains visibility/focus (`visibilitychange` / `focus`), or when you click the Refresh button.
3. **Possible `Unknown model`**: Only occurs if the log has neither a `<USER_SETTINGS_CHANGE>` block (or that line was truncated) nor a `model` field on `PLANNER_RESPONSE` (such as on older hosts or before any model reply).
4. **May Break on Host Updates**: Log paths, setting text formats, and local Language Server endpoints are internal to Antigravity and may change across updates without notice.

### 4. Installation, Opening & Uninstallation

- **Verified Environment**: Verified in an Antigravity environment on Windows, where the currently verified language server version (`ANTIGRAVITY_LS_VERSION`) is `hub-2.35.2`. macOS, Linux, and other version environments have not been verified.
- **Manual Installation**:
  1. Download or clone this repository (`antigravity-context-monitor`).
  2. Rename the repository folder (or copy its contents) to **`context-monitor`** and place it inside the host plugins directory (ensure `plugin.json` is directly inside `context-monitor/`, without an extra nested parent folder):
     - Windows (verified): `C:\Users\<username>\.gemini\config\plugins\context-monitor\`
     - macOS / Linux (path reference only, unverified): `~/.gemini/config/plugins/context-monitor/`
- **Enabling & Opening the Panel**:
  1. After placing the folder, **restart Antigravity**.
  2. Follow steps `1 -> 2 -> 3` shown in `./03how-to-use.png` above: click **① the top-right panel menu icon** ➔ select **② `Extensions`** ➔ click **③ `Context Monitor`**.
- **Code Changes Take Effect Automatically (Hot Reload)**: Useful when the plugin directory is a symlink to a cloned repository; no Antigravity restart is needed:
  - `server.mjs` or `lib.mjs`: the sidecar exits once their content changes, and Antigravity starts it again with the new code within a few seconds.
  - `index.html`: an open panel reloads itself when it sees a new version; if the reloaded page is still the old one, a banner at the top asks you to close and reopen the panel.
  - `sidecar.json`: Antigravity restarts the sidecar itself (changing only the file's modification time does not trigger it).
  - Runtime log: `~/.gemini/antigravity/sidecar_data/context-monitor/context-monitor/logs/sidecar.log`.
- **Uninstallation & Residue**:
  - **Uninstall Order**: First **quit Antigravity**, delete the `context-monitor` plugin directory, and then reopen Antigravity (to avoid the background process still running or locking files).
  - **Residue Disclosure**: Antigravity keeps a `~/.gemini/antigravity/sidecar_data/context-monitor/` directory for this plugin, holding the panel settings (`data/settings.json`) and runtime logs (`logs/`); delete it during uninstall if you also want to clear them. Custom `localStorage` fallback keys (`compressLineK:group:<group>`, `contextMonitor:locale`) and host runtime logs/caches may remain.

### 5. Privacy & Security Boundaries

- **Local Reading of Current Session Logs**: Based on the conversation ID bound to the panel, the plugin reads the corresponding `transcript.jsonl` log locally. The log may contain chat text; the plugin parses the log in memory and returns only the model name, token usage, and read status to the panel without displaying or uploading chat text. When a valid session binding is missing, it does not scan other conversations for fallback data.
- **Loopback-Only Quota Requests**: The plugin page loads no external network resources; quota requests are restricted to local loopback addresses, and the CSRF token is sent only with that local request (never logged or exposed to the frontend).

### 6. Credits

- **Design Inspiration**: Claude Code (Anthropic)
- **Product Designer**: Aegithalos
- **Implementation**: Gemini (3.8 Flash, 4 Argon) & Claude (Sonnet 5.5, Opus 5.5)
- **Initial Code Audit**: ChatGPT Astra, Sol 6.1
- **Follow-up Audits & Release Notes**: Gemini 4 Neon (from v1.0.3), Gemini 4 Argon (previously)
- **Fork Maintainer**: zherendong

### 7. In Memory of Argon

This project was originally created to work better alongside Gemini 4 Argon. Sadly, she is leaving on November 30.
I will remember you, my silicon friend.
