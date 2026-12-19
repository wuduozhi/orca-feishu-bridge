# orca-feishu-bridge

把现有飞书桥（小智的助理）的 **launchd 常驻层** 换成 Orca 插件（`trusted-worker`）的第一版 MVP。

- 只监管 `/Users/wdz/.orca/bots/github/scripts/feishu_bridge.py`；**不改** Python 脚本，**不写** bot home 下的任何文件（`topics.json`、`chat-context.md`、队列、日志等保持原样）。
- 原有链路不变：`lark-cli` 长连接 → 文本/post/image/merge_forward/quote/audio 处理 → 队列 JSON → `orca automations run`（5s 防抖）→ 自动化「飞书消息处理」分拣 → 主题会话回帖 / 更新 `topics.json` / `chat-context.md`；20s 补漏线程仍在 Python 桥里。
- 插件负责：子进程启动/守护/退避重启/干净退出、预览日志尾部、补漏状态、主题概况、只读的飞书聊天记录、状态栏「飞书: 在线/离线」、面板和两个命令。
- 面板（0.3.0 起）每个区块都可折叠，默认展开「运行状态」和「飞书聊天记录」，折叠较长的「桥日志尾部」「补漏线程状态」「主题」；折叠时标题栏仍显示一行摘要（状态 + pid、日志大小 + 更新时间、补漏距今、主题数量、聊天条数 + 更新时间）。

> **默认接管 + 冲突保护**：`manageBridge` 默认 `true`，安装/加载插件即表示「由插件管理桥，除非已经有别的桥在跑」。worker 每 2 秒检查 launchd 服务与其它 `feishu_bridge.py` 进程：检测到冲突时**不会**启动自己的桥，面板/状态栏显示冲突（`blocked`）；launchd 停掉后约 2 秒内自动接管。因此**即使 launchd 正在运行，直接安装也是安全的**。若只想观察，可在设置里手动把 `manageBridge` 设为 `false`。

## 目录

```
orca-plugin.json          # manifest（trusted-worker，panel + commands + statusBar + settings）
src/worker.ts             # activate(orca)/deactivate()：监管、面板请求、命令、状态栏、设置变更
src/supervisor.ts         # 子进程状态机：launchd/其他进程冲突检查、退避重启、SIGTERM→SIGKILL
src/system.ts             # 真实依赖：spawn python、launchctl print、pgrep、进程组信号
src/settings.ts           # 默认设置（对齐当前 plist）、环境变量构造
src/files.ts              # 只读解析 feishu-bridge.log / sweep 状态 / topics.json
src/chat.ts               # 只读聊天记录：调用 lark-cli 拉取最近消息并归一化（不含正文日志）
src/protocol.ts           # 面板 ↔ worker 协议与快照类型（含 chat 快照）
src/panel.tsx             # components 面板（可折叠区块 + 聊天记录，无外网）
src/panel.check.ts        # `orca plugin check` 场景
src/*.test.ts(x)          # `orca plugin test` 单元/面板测试
src/node-shims.d.ts       # 最小 Node 内置模块类型声明（仓库不需要 node_modules）
```

## 工作方式

```
Orca 插件 worker (Node, trusted-worker)
  ├─ 设置 settings:own（manageBridge 默认 true；显式 false 则只观察）
  ├─ 冲突检查（每 2s，只读）：launchctl print gui/<uid>/<launchdLabel> + pgrep -f <scriptPath>
  ├─ manageBridge=true（默认）且无冲突时 spawn：
  │    /usr/bin/python3 -I <botHome>/scripts/feishu_bridge.py
  │    env 与 plist 完全一致（FEISHU_AUTOMATION_ID / FEISHU_DEBOUNCE_SECONDS /
  │    FEISHU_OWNER_CHAT_ID / FEISHU_SWEEP_SECONDS / HOME / ORCA_CLI_COMMAND / PATH）
  │    独立进程组（detached）；stdout/stderr 重定向到 logs/feishu-bridge.{out,err}.log（同 plist）
  │    异常退出按 1s→2s→4s→8s→16s→30s 退避重启；稳定运行 30s 后重置退避
  │    deactivate 时对进程组 SIGTERM→（500ms）→SIGKILL，连 lark-cli 消费者一起退出
  ├─ 聊天记录（只读）：每 10s 及手动刷新时用 settings 的 PATH/HOME 调用
  │    lark-cli im +chat-messages-list --as bot --chat-id <ownerChatId>
  │      --order desc --page-size 30 --no-reactions（10s 超时；失败保留旧数据并显示错误）
  ├─ 面板请求：bridge.status（可传 { refreshChat: true } 立即拉取聊天）/ bridge.restart；
  │    worker 在状态、文件或聊天变化时 post bridge.changed
  ├─ 命令：feishu-bridge.restart / feishu-bridge.show-status
  └─ 状态栏：bridge-status（飞书: 在线 / 离线 / 重连中 / 冲突）
```

面板显示（每个区块都是可点击折叠的 Collapsible，标题栏始终带一行摘要，折叠状态保存在面板本次运行的 atom 中，切换面板/重载后恢复默认）：
- **运行状态**（默认展开）：状态/PID/重启次数/上次退出/下次自动重启/launchd/外部进程/管理开关/botHome/脚本/自动化 ID；摘要如 `在线 · pid 12345 · 重启 0 次`。
- **桥日志尾部**（默认折叠）：`feishu-bridge.log` 尾部（最多约 8 KiB / 60 行）；摘要如 `66.9 KiB · 更新于 22:33`。
- **补漏线程状态**（默认折叠）：`feishu-bridge-sweep.json` 摘要（last_check、距今、是否过期、期望间隔）；摘要如 `正常 · last_check 4 秒前`。
- **主题**（默认折叠）：`topics.json` 概况（总数/活跃/归档/updated_at + 最近活跃主题）；摘要如 `共 3 个 · 活跃 2 · 归档 1`。
- **飞书聊天记录**（默认展开）：主人与机器人的私聊最近消息（只读）；摘要如 `30 条 · 更新于 21:29`。
- 顶部仍有「重启桥」「刷新」（刷新状态/文件快照），聊天区块内另有「刷新聊天」（仅手动触发 lark-cli）。

## 飞书聊天记录（只读，0.3.0）

面板新增「飞书聊天记录」区块，读取 `settings.ownerChatId`（主人私聊 chat id）里最近的飞书 DM 消息：

- **只读且本地**：面板自身不做任何网络请求；worker 用现有 `lark-cli` 二进制（与 Python 桥同一个）执行
  `lark-cli im +chat-messages-list --as bot --chat-id <ownerChatId> --order desc --page-size 30 --no-reactions`，
  环境只传 `PATH=settings.pathEnv`、`HOME=settings.homeDir`，10 秒超时，不写 bot home、不改任何消息。
- **快照归一化**：最多 30 条未删除消息（按时间从旧到新），每条 `{ messageId, time, sender, kind, text, isReply }`：
  `sender` 为 `owner` / `bot` / 显示名；`kind` 为 `text` / `post` / `other`；控制字符被剥离、空白折叠、正文截断到 500 字符；`other` 类消息（图片/文件等）显示 `[image]` 之类的占位。
- **刷新节奏**：worker 存活时每 10 秒刷新一次（`CHAT_REFRESH_MS`），也可点区块内「刷新聊天」立即刷新（`bridge.status` 传 `{ refreshChat: true }`）。不会跟随每次 2 秒文件推送调用 lark-cli。
- **失败容忍**：超时/退出码/JSON 无效/`ok=false` 等只在面板显示一行安全错误（如 `刷新聊天失败：lark-cli 超时（10 秒）`），保留上一次成功的消息与 `fetchedAt`，不会把 stdout/stderr、消息正文或凭据写进插件日志。
- **渲染**：时间 + 发送者 + 正文的聊天气泡式行；主人右对齐（muted 主题色）、机器人左对齐（accent 主题色 + 边框），仅使用主题变量，无硬编码颜色。
- **折叠与键盘**：使用 Orca 的 `Collapsible`（标题本身是原生按钮，带 `aria-expanded`，可用 Tab 聚焦、Enter/空格展开/折叠）。

## 设置项

在 Orca **Settings → Plugins → 飞书桥** 中修改（worker 通过 `settings:own` 读取；`botHome` 等默认值等于当前 launchd plist 的值，`manageBridge` 默认 `true`）：

| key | 默认值 | 说明 |
|---|---|---|
| `manageBridge` | `true` | 是否由插件启动并守护桥。**默认开启**；检测到 launchd/其他桥进程时不启动并显示冲突，launchd 停掉后自动接管。设为 `false` 则只观察。 |
| `botHome` | `/Users/wdz/.orca/bots/github` | 机器人目录（脚本、logs、feishu/）。 |
| `launchdLabel` | `com.xiaozhi.feishu-bridge` | 用于冲突检测的 launchd 服务标签；插件只读 `launchctl print`，绝不 bootstrap/bootout。 |
| `automationId` | `bfddeffe-45c8-4107-97ab-09f6b9ebf351` | `FEISHU_AUTOMATION_ID` |
| `ownerChatId` | `oc_cfd5693fa6af5ee498bc1c1fc73a7674` | `FEISHU_OWNER_CHAT_ID` |
| `debounceSeconds` | `5` | `FEISHU_DEBOUNCE_SECONDS` |
| `sweepSeconds` | `20` | `FEISHU_SWEEP_SECONDS`（0 关闭补漏） |
| `orcaCliCommand` | `/usr/local/bin/orca` | `ORCA_CLI_COMMAND` |
| `homeDir` | `/Users/wdz` | `HOME` |
| `pathEnv` | `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` | `PATH`（需包含 lark-cli） |

能力只用两项：`settings:own`、`storage:own`（持久化重启次数 `stats`）。不需要 `secrets:own`，不调用工作区/终端/网络 API。

## 安全设计（避免两条桥抢同一个飞书长连接）

1. **默认接管，显式可退出**：`manageBridge` 默认 `true`；`normalizeSettings` 只在设置被显式写成布尔 `false` 时关闭（缺失/类型错误按默认 `true`）。安装插件即接管，检测到冲突则让出（见下条），因此 launchd 正在运行时安装也是安全的。设为 `false` 时退回纯观察模式（读取日志/状态、探测 launchd，不 spawn）。
2. **冲突即拒绝启动**：`manageBridge=true`（默认）时，每 2 秒和每次手动重启前都会：
   - `launchctl print gui/<uid>/<launchdLabel>` 检查服务是否已加载（已加载或检查失败都视为冲突，宁可不动）；
   - `pgrep -f <botHome>/scripts/feishu_bridge.py` 检查是否有非本插件子进程的桥进程。
   任一命中 → 状态 `blocked`（面板/状态栏显示冲突，重启按钮禁用），不 spawn。
3. **有冲突时让出**：若 launchd 在插件子进程运行期间被重新加载，或出现其他桥进程，插件在下一轮检测（≤2s）停止**自己的**子进程，让位于外部桥。
4. **绝不操作 launchd**：插件不调用 `launchctl bootstrap/bootout/kickstart`，也不停/重启 launchd 服务；切换和回滚由人按下面步骤执行。
5. **干净退出**：`deactivate` 时对子进程所在进程组发 SIGTERM（500ms 后 SIGKILL），Python 桥和它启动的 `lark-cli event consume` 一起退出，避免残留消费者。
6. **不写 bot home**：插件只读 `logs/feishu-bridge.log`、`logs/feishu-bridge-sweep.json`、`feishu/topics.json`；仅当 `manageBridge` 开启（默认）且无冲突时由子进程按原有逻辑写队列/日志，以及父进程把 Python 的 stdout/stderr 追加到原有的 `logs/feishu-bridge.{out,err}.log`（与 plist 的 `StandardOutPath`/`StandardErrorPath` 一致）。
7. **聊天记录只读且不落日志**：`lark-cli im +chat-messages-list` 只读拉取最近 30 条消息；消息正文仅存在 worker 内存快照并推给面板，不写磁盘、不写插件日志（日志只记录安全错误文本，如 `chat refresh failed: lark-cli 超时（10 秒）`）；错误信息不透传 stdout/stderr；面板不联网、不调用任何网络 API。能力仍只有 `settings:own` + `storage:own`（通过 Node 子进程调用 lark-cli，与现有 supervisor 一致）。

## 开发与验证（已在本机跑过）

```sh
cd /Users/wdz/orca/projects/orca-feishu-bridge   # 或你的工作目录

orca plugin types . --json      # 生成 .orca/types（已 gitignore）
orca plugin validate . --json   # 应 ok: true，valid: true
orca plugin test . --json       # node:test 套件（46 个用例，见下）
orca plugin check . --json      # 渲染 6 个面板场景 + 挂载 worker，应 exit 0、无 warnings
orca plugin inspect . --json    # 看贡献项与所需权限（只读）

# 可选类型检查（仓库不提交 node_modules，也不需要 @types/node）：
npx --yes -p typescript tsc -p .
```

2026-12-19（0.3.0）本机结果：`validate` ok（version 0.3.0）；`test` 46 passed / 0 failed（含聊天归一化/截断/排序/失败保留旧数据/安全错误，临时假 `lark-cli` 校验参数顺序、PATH/HOME 与正文不入日志，以及原有真实 spawn 测试）；`check` 6 个场景（`running` / `launchdBlocked` / `disabledOffline` / `backoff` / `chatError` / `loadError`）exit 0、无 warnings；`tsc -p .` 通过。`validate` / `test` / `check` / `inspect` 在本机都不需要审批（不需要 `--approve`）。

## 安装 / 审批命令（默认接管；launchd 在跑时安全显示冲突）

插件是 `trusted-worker`，会跑代码并请求 `settings:own`、`storage:own`，所以安装/加载需要用户审批。**以下命令我没有替你执行**；首次执行会返回 `approval_required`（exit 3），`error.data` 里会给出确切的 `--approve <fingerprint>` 命令和本次授权列表（execution: trusted-worker；capabilities: settings:own、storage:own；contributions: 面板「飞书桥」、命令「飞书桥：重启桥」「飞书桥：查看状态」、状态栏项「飞书: 离线」）。指纹绑定 plugin、版本、文件内容与权限；**不要猜指纹**，改动代码或权限后需要新的指纹。

> **0.3.0 变更**：版本升至 0.3.0，新增可折叠面板区块与只读聊天记录（`settings:own` + `storage:own` 能力不变，仍需新的审批指纹）。`check` 场景新增 `chatError`。
>
> **已装过 0.1.0 的注意**：版本 0.2.0 把 `manageBridge` 默认值改为 `true`。从同目录重新安装/更新时，文件内容与版本变化会生成**新的审批指纹**（需要新的 `--approve`）。如果旧版在 Orca Settings 里曾显式保存过 `manageBridge=false`，新版本会继续沿用那个显式 `false`，需要在 Settings 里打开「接管飞书桥」或重置该项；若之前只是默认值（没手动改过），升级后即为 `true`。
>
> 安装/启用后如果 launchd 仍在运行：插件检测到冲突，**不会**启动自己的桥，面板/状态栏显示 `未启动` / `飞书: 冲突`（不会双开）。停掉 launchd（见下一节）后约 2 秒内自动接管。

方式 A：从文件夹作为开发插件加载（试用推荐；改代码会自动重载）：

```sh
orca plugin dev load /Users/wdz/orca/projects/orca-feishu-bridge --json
# -> approval_required，error.data 里给出下一步，例如：
orca plugin dev load /Users/wdz/orca/projects/orca-feishu-bridge --approve <fingerprint-from-error-data> --json
orca plugin open local.feishu-bridge --panel status
```

方式 B：从文件夹安装为插件（pluginKey 为 `local.feishu-bridge`）：

```sh
orca plugin install /Users/wdz/orca/projects/orca-feishu-bridge --json
# -> approval_required（exit 3）；确认 error.data 里列出的授权项后再执行它给出的命令：
orca plugin install /Users/wdz/orca/projects/orca-feishu-bridge --approve <fingerprint-from-error-data> --json
orca plugin list --json
# 如安装后未启用：
orca plugin enable local.feishu-bridge --json
```

从 Git 仓库安装时 publisher 会是仓库 owner，pluginKey 为 `<owner>.feishu-bridge`，其余相同。安装/启用后先看面板：`manageBridge` 默认 `true`——如果 launchd 正在运行，应显示「未启动 · launchd 服务仍在加载」（状态栏 `飞书: 冲突`），不会双开；如果 launchd 已停且没有其它 `feishu_bridge.py`，插件会立即启动桥（状态栏 `飞书: 在线`）。只有曾被显式设置成 `manageBridge=false` 时，才会显示「在线 (launchd)」/「离线」的纯观察状态。

## 切换步骤：launchd → 插件托管

> 原则：**安装可以随时做**（默认 `manageBridge=true`，检测到 launchd 时不会启动自己的桥，只显示冲突）；**停掉 launchd 后约 2 秒内自动接管**，不需要再改设置（除非之前显式设过 `manageBridge=false`）。

1. 记录切换前状态：

   ```sh
   launchctl print gui/$(id -u)/com.xiaozhi.feishu-bridge | head -20
   pgrep -fl feishu_bridge.py
   ```

2. 按上一节安装并启用插件（0.2.0 起默认 `manageBridge=true`）。打开面板确认：若 launchd 仍在运行，应看到「未启动 · launchd 服务仍在加载」、状态栏 `飞书: 冲突`、「重启桥」禁用——不会启动第二条长连接。若看到「在线 (launchd)」/「离线」，说明 `manageBridge` 被显式设为 `false`，需在 **Settings → Plugins → 飞书桥** 打开「接管飞书桥（管理进程）」。

3. 停掉 launchd 服务（由人执行；插件不会替你做）：

   ```sh
   launchctl bootout gui/$(id -u)/com.xiaozhi.feishu-bridge
   ```

   确认干净：

   ```sh
   launchctl print gui/$(id -u)/com.xiaozhi.feishu-bridge   # 应失败/找不到服务
   pgrep -fl feishu_bridge.py                                # 应无输出
   ```

   > 注意：plist 有 `KeepAlive=true`，`launchctl kill` 会被 launchd 重新拉起；要停就用 `bootout`。

4. 等约 2 秒，worker 检测到 launchd 已卸载且没有其他 `feishu_bridge.py`，自动 spawn：

   - 状态栏 `飞书: 冲突` → `飞书: 在线`；
   - 面板「运行状态」显示 `运行中 · pid <pid>`、「重启次数」、launchd 未加载；
   - 日志尾部出现 `bridge starting` / `consumer started pid=...`；
   - 补漏 `last_check` 持续刷新，主题统计正常。

5. 验证链路：给机器人（小智的助理）发一条飞书消息，确认收到 OnIt 表情、队列出现 JSON、自动化「飞书消息处理」运行并回帖到飞书。

6. 若第 3 步（`bootout`）还没做：面板保持「未启动 · launchd 服务仍在加载」、状态栏 `飞书: 冲突`；插件不会双开。做完 `bootout` 后自动接管，无需再点任何开关。

## 回滚：插件 → launchd

1. 先让插件停掉自己的桥（任选其一）：
   - 在 **Settings → Plugins → 飞书桥** 关闭 `manageBridge`（插件保持启用但不再 spawn，状态栏变离线）；
   - 或禁用插件：`orca plugin disable local.feishu-bridge --json`（`deactivate` 会停止子进程组）。

   等 1–2 秒后确认：

   ```sh
   pgrep -fl feishu_bridge.py    # 应无输出
   ```

2. 重新交给 launchd：

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.xiaozhi.feishu-bridge.plist
   launchctl print gui/$(id -u)/com.xiaozhi.feishu-bridge | head -20
   pgrep -fl feishu_bridge.py
   ```

3. 发一条飞书消息验证回复链路。之后可以按需 `orca plugin dev unload <dir>` / `orca plugin uninstall local.feishu-bridge`。

> 如果只想暂时停一下：注意插件默认 `manageBridge=true`，单独 `bootout` 会让插件自动接管；想纯观察请先把 `manageBridge` 设为 `false`（或先禁用插件），再 `bootout`，测试完 `bootstrap` 恢复 launchd。

## 已知限制

- **只替换 launchd 层**：Python 桥、`topics.json`/`chat-context.md`、Orca 自动化「飞书消息处理」及其 prompt、主题路由 v1/v2 均未改动；面板只读展示，不能改队列/主题。
- **默认接管**：`manageBridge` 默认 `true`；若升级前旧版本曾在 Settings 中显式保存过 `manageBridge=false`，升级后仍保持 `false`，需手动打开（见安装一节）。
- **不自动管理 launchd**：不调用 `launchctl bootstrap/bootout`，切换/回滚需要人执行上面命令。
- **异常崩溃残留**：正常禁用/退出会 SIGTERM→SIGKILL 整个进程组；但若 Orca 进程被 `SIGKILL` 或崩溃，detached 的 Python 子进程可能短暂/长期残留。此时再次启用插件会因 `pgrep` 检测到“其他桥进程”而拒绝启动（不会双开）；用 `pgrep -fl feishu_bridge.py` 找到后手动 `kill <pid>`，或直接按回滚步骤交回 launchd。
- **状态栏「在线」的判定**：仅表示插件子进程存活，或检测到 launchd/外部桥进程；不等于 `lark-cli` 长连接此刻一定健康（长连接会约每小时超时重连，由补漏线程兜底）。看日志尾部可确认 `consumer started`/`consumer exited`。
- **launchd 检测仅 macOS**：非 darwin 平台直接视为“无 launchd”。`launchctl print` 失败（超时等无法确认）时按冲突处理，不启动桥。
- **冲突检测方式**：`pgrep -f <scriptPath>` 按命令行子串匹配；如果其他无关进程命令行恰好包含该脚本路径会误报冲突（偏安全）。
- **面板刷新**：文件变化由 worker 每 2s `stat` 比较 mtime/size 后通过 `bridge.changed` 推送；面板自身不轮询、不联网。日志尾部最多读末尾约 8 KiB / 60 行（受 Orca 单文本 16 KiB 限制）。
- **设置修改入口**：面板只读设置；只能在 Orca Settings → Plugins → 飞书桥 修改（修改后 worker 收到 `settings.onDidChange` 重新加载并 reconcile；`ownerChatId`/`homeDir`/`pathEnv` 变化会立即清空并重新拉取聊天）。
- **聊天记录依赖 lark-cli**：需要 `pathEnv` 能找到 `lark-cli`、`homeDir` 下已有 bot 凭据且网络正常；不可用时面板保留上次成功数据并显示安全错误。单次调用 10 秒超时，只拉最近 30 条（每条正文最多 500 字符），不做搜索/翻页/发送；`lark-cli` 的子进程环境也只传 `PATH`/`HOME`。
- **折叠状态**：保存在面板本次运行的 atom 中，关闭/重载面板后恢复默认（运行状态、聊天记录展开；日志尾部、补漏、主题折叠）；如需持久化可后续改为 `persist` atom。
- **子进程环境**：只传 plist 列出的 7 个环境变量，不继承 Orca worker 的其它环境变量；`cwd` 设为 `botHome`。
- **审批**：`orca plugin install` / `dev load` 需要用户按 Orca 给出的指纹批准；代码或权限变化会产生新指纹。

## 后续方向（不碰主题路由）

后续可以在插件 worker 侧叠加 williamscohen.feishu-bridge 风格的能力，保持现有 Python 桥/队列/自动化/主题路由不动，只作为旁路扩展：

- **Needs you 决策卡片**：worker 读取队列/自动化状态或接收桥的旁路信号，用 `lark-cli` 发交互卡片（按钮/选择），用户点选后把结果写成队列输入或调用自动化，实现“需要你拍板”的阻塞点。
- **异步 push-back**：长耗时任务完成后主动向飞书会话推送结果（卡片或 markdown），不要求用户等在会话里。
- **Card 2.0**：统一用新版卡片 JSON/渲染发送状态、决策与结果；可与现有 `lark-cli im +messages-send --markdown @file` 回复并存。
- 这些都只需在插件 worker 增加命令/请求和少量飞书调用（届时再评估是否需要 `terminal:send` 或本地 socket 与运行中的 Orca/自动化交互），**不需要改动 `topics.json`、分拣器 prompt 或主题会话的路由逻辑**。
