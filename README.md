# orca-feishu-bridge

用 Orca 插件（`trusted-worker`）监管本地飞书桥（`feishu_bridge.py`）的常驻层：子进程守护、冲突保护、可折叠面板（运行状态 / 日志 / 补漏 / 主题 / 只读聊天记录与图片缩略图 / 个人消息监听 / 草稿 / autoSend / 事件消费者 / 错误日志）、状态栏与命令。仓库自带一份可复用的 `bridge/feishu_bridge.py`、模板和 MIT 许可证，不含任何个人常量；插件设置全部可自动检测。

0.6.0 起桥本身还吸收了三块「个人助理」能力（全部由配置开启，默认关闭）：
- **reaction 秒级确认**：桥额外维持 `lark-cli event consume im.message.reaction.created_v1 --as bot` 消费者；主人在草稿通知上点允许的表情（默认 `OK,THUMBSUP,DONE,CHECK_MARK,WHITE_HEAVY_CHECK_MARK`）即以主人 user 身份引用回复原消息（幂等）并回执。
- **个人消息监听**：后台线程按 `personalWatch.pollSeconds` 扫描最近活跃的真人私聊与群里 @ 主人的消息 → 粗筛系统问题 → 调 `orcaQaCommand`（结构化 JSON 输出）→ 生成草稿 → 按 `autoSend` 规则自动回复或发草稿通知。
- **机器人入口指令**：主人发给 bot 的消息若匹配 `回复/发/取消/草稿/看` 或 `信任/不信任/白名单/开启自动发送/关闭自动发送` 等指令，桥直接处理并以 bot 身份回主人，不写队列、不进分拣器。
- **外部会话只出草稿**：监听/建档时记录来源会话 `external`（来自 `lark-cli im +chat-list` 的 `external` 字段，群与私聊通用）；外部会话草稿 `autoSend` 恒为 false（原因 `external_chat`），点 👍 / `回复` / `发` 等确认指令不会调用 user 身份发送，而是回主人「这是外部群/外部会话，飞书不允许应用以你的身份发消息，请手动复制草稿回复」并附草稿内容，草稿状态标 `manual`（不会标 `sent`）。

- 只监管 `<botHome>/scripts/feishu_bridge.py`；插件本身**不写** bot home 下的任何文件（`topics.json`、`chat-context.md`、队列、日志、草稿、状态等由桥/自动化按原有逻辑写入）。
- 原有链路：`lark-cli` 长连接（`lark-cli event consume`）→ 文本/post/image/merge_forward/quote/audio 处理 → 队列 JSON → `orca automations run`（防抖）→ 自动化「飞书消息处理」分拣 → 主题会话回帖 / 更新 `topics.json` / `chat-context.md`；断线补漏线程仍在 Python 桥里。
- 插件负责：子进程启动/守护/退避重启/干净退出、预览日志尾部、补漏状态、主题概况、只读聊天记录（含图片缩略图）、个人监听/草稿/autoSend/消费者/错误日志快照、状态栏「飞书: 在线｜草稿 N」/离线/冲突/未配置、面板和两个命令。
- **默认接管 + 冲突保护**：`manageBridge` 默认 `true`，安装/加载插件即表示「由插件管理桥，除非已经有别的桥在跑」。worker 每 2 秒检查 launchd 服务（仅在配置了 `launchdLabel` 时探测）与其它 `feishu_bridge.py` 进程：检测到冲突时**不会**启动自己的桥，面板/状态栏显示冲突（`blocked`）；冲突消失后约 2 秒内自动接管。若只想观察，可在设置里把 `manageBridge` 设为 `false`。
- **设置自动检测**：`botHome`、`ownerChatId`、`ownerOpenId`、`automationId`、`HOME`、`PATH` 默认都不写死个人值，留空时自动解析（见下文）；解析结果与来源显示在面板「运行状态」中。无法唯一确定 `botHome` 时进入「未配置」状态并提示，不会崩溃或误启动。

## 目录

```
orca-plugin.json          # manifest（trusted-worker，panel + commands + statusBar + settings）
LICENSE                   # MIT
bridge/feishu_bridge.py   # 通用 Python 桥（无个人常量；环境变量 + feishu/bridge-config.json 回退）
bridge/feishu_personal.py # 个人助理模块：草稿库/幂等发送/监听扫描/QA/autoSend/reaction/指令/审计
bridge/orca_qa.py         # 结构化 orca-qa CLI（要求模型返回 JSON；兼容旧纯文本按 low）
bridge/feishu_store.py    # 共享状态 CLI（topics list/touch/upsert、context append；文件锁 + 锁内合并 + 原子写；仅标准库）
bridge/test_feishu_store.py    # feishu_store.py 单元测试（仅标准库 unittest）
bridge/test_feishu_personal.py # 个人助理模块 + orca_qa 解析单测（仅标准库 unittest，无网络）
templates/
  topics.json             # topics.json 最小示例
  chat-context.md         # chat-context.md 空示例
  feishu-sorter-prompt.md # 可选「飞书消息处理」分拣自动化 prompt 模板（<BOT_HOME>/<BOT_NAME> 占位）
src/worker.ts             # activate(orca)/deactivate()：监管、面板请求、命令、状态栏、设置变更
src/supervisor.ts         # 子进程状态机：配置检查、launchd/其他进程冲突检查、退避重启、SIGTERM→SIGKILL
src/resolve.ts            # 设置解析/自动检测（botHome、ownerChatId、ownerOpenId、automationId）
src/system.ts             # 真实依赖：spawn python、launchctl print、pgrep、进程组信号
src/settings.ts           # 通用默认设置、环境变量构造、脚本路径
src/files.ts              # 只读解析 feishu-bridge.log / sweep 状态 / topics.json
src/chat.ts               # 只读聊天记录 + 图片下载/sips 缩略图/内存缓存/归一化（不把正文写入日志）
src/protocol.ts           # 面板 ↔ worker 协议与快照类型（含设置解析来源、chat 快照）
src/panel.tsx             # components 面板（可折叠区块 + 聊天记录/图片，无外网）
src/panel.check.ts        # `orca plugin check` 场景
src/*.test.ts(x)          # `orca plugin test` 单元/面板/worker 测试
src/node-shims.d.ts       # 最小 Node 内置模块类型声明（仓库不需要 node_modules）
```

## 依赖

### 最小可用（bot 对话桥 + 插件监管）

- **Orca**：含 `orca` CLI（`orca plugin` 管理插件、`orca automations run` 触发分拣、`orca bot`/`orchestration` 供问答与主题会话使用）以及至少一个 Orca bot / bot home（标准布局 `<botHome>/{scripts/feishu_bridge.py, bot.json, feishu/, logs/, qa/}`）。
- **lark-cli**：已以机器人身份登录（`lark-cli ... --as bot`），能消费 `im.message.receive_v1`（可选 `im.message.reaction.created_v1`），并能以 bot 身份收发消息、读取会话。`event consume` 需要本机 event bus/cron 可用。
- **Python 3（仅标准库）**：桥脚本与内置 `bridge/orca_qa.py`、`bridge/feishu_personal.py` 只用标准库；插件以 `/usr/bin/python3 -I` 启动桥。
- **macOS `sips`**（仅聊天记录图片缩略图）：缺失时聊天图片显示占位，不影响其它功能。

### 完整个人助理（在上述基础上额外需要）

- **Orca bot 与问答会话**：`orcaQaCommand` 默认使用插件内置 `bridge/orca_qa.py`，通过 `orca` CLI 自动创建/复用 `ORCA-QA Bridge` 终端与 Orca bot 的「系统问答」会话；`<botHome>/bot.json` 的 `name` 用于定位 bot（或用 `FEISHU_QA_BOT` 覆盖）。
- **lark-cli user 授权**：个人监听以 `--as user` 读取 `im +chat-list`、`im +chat-messages-list` 与消息 `mentions`/reactions；以主人身份引用回复需 `im:message.send_as_user` 等 user 权限。**`external=true` 的外部群/外部会话受飞书 tenant policy 限制，以 user 身份发送会被 230027 `user_unauthorized` 拒绝**，因此桥对 `external` 会话只出草稿、点 👍/回复只提示手动复制，不调用 user 发送。
- **可选 `docsRoot`**：只读文档目录（`qa.docsRoot`），供 QA 检索；`kbSearchCommand` 可另行配置，默认不依赖任何外部脚本。不配置 `docsRoot` 时 QA 仍可查通用仓库/代码。
- **可选主题路由自动化**：仅在需要「分拣器 + 主题会话 + `topics.json`/`chat-context.md`」时配置 Orca 自动化「飞书消息处理」（prompt 用 `templates/feishu-sorter-prompt.md`）；不配置时桥仍可作为 bot 对话桥 + 个人监听/草稿/autoSend 使用。

### 可选组件

- **ffmpeg + whisper**：仅当自动化/语音处理流程需要转写语音消息时使用。
- **`bridge/feishu_store.py`**：主题路由/微信桥共享文件锁工具（供分拣器/主题会话 CLI 使用）；插件桥本身不依赖它。
- **旧外部脚本（兼容回退，非必需）**：`scripts/feishu_dm_poll.py`、`scripts/feishu_dm_draft.py`、`scripts/feishu_dm_reaction.py`、`scripts/orca_qa.py`、`scripts/kb_search.py`、`~/.local/bin/orca-qa` 均不是插件默认依赖；相关能力已内置到 `bridge/feishu_personal.py` 与 `bridge/orca_qa.py`（自定义 `orcaQaCommand`/`kbSearchCommand` 时才可能调用外部命令）。

## 新用户安装

前置条件：

- Orca >= 1.4.248（`orca-plugin.json` 的 `engines.orca`），本插件只用 `settings:own` 与 `storage:own` 能力。
- Python 3：`/usr/bin/python3`（macOS 自带；桥用 `python3 -I` 启动，不继承用户 site-packages）。
- `lark-cli` 已安装并在 `PATH` 中（默认会自动补充 `/opt/homebrew/bin` 与 `/usr/local/bin`），且已以你的飞书机器人身份登录（配置在 `HOME` 下，例如 `lark-cli auth status`）。
- macOS 自带 `sips`（图片缩略图需要；缺失时聊天图片显示 `[图片：缩略图生成失败]` 占位，不影响其它功能）。
- 可选：`ffmpeg` + `whisper`（仅当你的自动化/语音处理流程需要转写语音消息时）。

步骤：

1. 准备 bot home（任意目录，例如 `~/.orca/bots/my-bot`；如果 `~/.orca/bots` 下只有一个带 `scripts/feishu_bridge.py` 的目录，插件会自动识别，无需填写 `botHome`）：

   ```sh
   mkdir -p ~/.orca/bots/my-bot/{scripts,logs,feishu,qa}
   cp bridge/feishu_bridge.py ~/.orca/bots/my-bot/scripts/feishu_bridge.py
   cp bridge/feishu_personal.py ~/.orca/bots/my-bot/scripts/feishu_personal.py
   cp bridge/feishu_store.py ~/.orca/bots/my-bot/scripts/feishu_store.py
   cp templates/topics.json ~/.orca/bots/my-bot/feishu/topics.json
   cp templates/chat-context.md ~/.orca/bots/my-bot/feishu/chat-context.md
   ```

   > `bridge/orca_qa.py` 由插件直接以 `python3 <插件安装目录>/bridge/orca_qa.py` 调用，不需要复制到 bot home 或 `~/.local/bin/orca-qa`；旧的 `scripts/orca_qa.py` / `~/.local/bin/orca-qa` 仅作为兼容回退保留，可删除。

2. （可选但推荐）在 `<botHome>/feishu/bridge-config.json` 写本地配置（**不要提交到仓库**；权限建议 `600`）：

   ```json
   {
     "ownerOpenId": "ou_你的主人open_id",
     "ownerChatId": "oc_你的主人私聊chat_id"
   }
   ```

   这是 `bridge/feishu_bridge.py` 的回退配置：环境变量 `FEISHU_OWNER_OPEN_ID` / `FEISHU_OWNER_CHAT_ID` 优先；插件 0.4.0 会自动传入这两个变量，旧版本（0.3.0 等）只传 `FEISHU_OWNER_CHAT_ID` 时也能靠它工作。`topics.json` 里有 `feishu_chat_ids` 时 `ownerChatId` 也可自动取到，`ownerOpenId` 也可由插件从 `lark-cli` 最近消息里检测并缓存，所以配置文件不是必须的。

3. 创建 Orca 自动化（可选，只有需要「主题会话 + `topics.json` 路由」时才需要）：在 Orca 里新建一个名为 **「飞书消息处理」** 的自动化，prompt 用 `templates/feishu-sorter-prompt.md`，把 `<BOT_HOME>` 换成你的 bot home 绝对路径、`<BOT_NAME>` 换成你的机器人显示名。插件默认按名称自动检测它的 id；也可以之后在设置里手填 `automationId`。不创建自动化时桥仍会把消息写入队列，并在日志里提示 `no FEISHU_AUTOMATION_ID set`。

4. 安装/加载插件（需要用户审批；不会自动执行）：

   ```sh
   # 开发模式（从文件夹加载，改代码自动重载）
   orca plugin dev load /path/to/orca-feishu-bridge --json
   # 按返回的 approval_required 提示审批后再执行一次（--approve <fingerprint>）
   orca plugin open local.feishu-bridge --panel status

   # 或从文件夹安装
   orca plugin install /path/to/orca-feishu-bridge --json
   orca plugin install /path/to/orca-feishu-bridge --approve <fingerprint> --json
   ```

   首次安装后打开面板确认：botHome/ownerChatId/ownerOpenId/automationId 已解析（每项后面显示来源），状态栏为「飞书: 在线」，日志尾部出现 `bridge starting` / `consumer started`。发一条飞书消息验证回帖链路。

## 自动检测与设置

设置可在 **Orca Settings → Plugins → 飞书桥** 修改，全部留空即可自动检测；显式填写永远优先。解析结果显示在面板「运行状态」（`值 · 来源`）。

| key | 默认值 | 说明 |
|---|---|---|
| `manageBridge` | `true` | 是否由插件启动并守护桥。检测到冲突（launchd 或另一个 `feishu_bridge.py`）时不启动并让出。设为 `false` 只观察。 |
| `botHome` | `""`（自动） | 机器人目录。留空扫描 `<HOME>/.orca/bots/*/scripts/feishu_bridge.py`；唯一命中即采用，找不到或有多个候选时进入「未配置」并提示填写。 |
| `launchdLabel` | `""`（跳过） | 可选的 launchd 服务标签。留空跳过 `launchctl print` 探测（仍会检测其它 `feishu_bridge.py` 进程）；填写后额外报告 launchd 冲突。插件绝不执行 `bootstrap/bootout/kickstart`。 |
| `automationId` | `""`（自动） | `FEISHU_AUTOMATION_ID`。留空从 `orca automations list --json` 按名称「飞书消息处理」检测；找不到时桥只入队不运行自动化。 |
| `ownerChatId` | `""`（自动） | 主人私聊 chat id。留空依次取 `<botHome>/feishu/topics.json` 的第一个 `feishu_chat_ids` 项、`bridge-config.json` 的 `ownerChatId`。 |
| `ownerOpenId` | `""`（自动） | 主人 open_id（桥只处理该发送者）。留空依次取 `bridge-config.json` 的 `ownerOpenId`、插件 storage 缓存（按 `ownerChatId` 绑定）、`lark-cli im +chat-messages-list --page-size 10` 里第一个 `sender_type=user` 的 `sender.id`（检测成功后写入插件 storage 缓存）。 |
| `debounceSeconds` | `5` | `FEISHU_DEBOUNCE_SECONDS`（消息合并窗口）。 |
| `sweepSeconds` | `20` | `FEISHU_SWEEP_SECONDS`（断线补漏间隔；0 关闭）。 |
| `orcaCliCommand` | `orca` | `ORCA_CLI_COMMAND`；解析命令时同时作为自动检测 automationId 的 CLI。 |
| `homeDir` | `""`（当前 HOME） | 传给子进程和 `lark-cli`/`orca` 检测的 `HOME`。留空取 Orca 进程的 `HOME`（缺失时 `os.homedir()`）。 |
| `pathEnv` | `""`（当前 PATH + 补充） | 传给子进程和检测命令的 `PATH`。留空使用当前进程 `PATH`，并补充 `/opt/homebrew/bin`、`/usr/local/bin`。 |
| `personalWatch.enabled` | `false` | 个人消息监听开关。也可在 `<botHome>/feishu/bridge-config.json` 的 `personalWatch.enabled` 设置本地默认；Settings 里显式改过后优先。 |
| `personalWatch.pollSeconds` | `60` | 后台扫描间隔（秒）。 |
| `personalWatch.watchP2P` | `true` | 扫描最近活跃的真人 p2p 私聊（排除 bot / agent / 自己）。 |
| `personalWatch.watchGroups` | `true` | 扫描最近活跃群里 @ 主人 的消息（不包含 @所有人）。 |
| `personalWatch.maxChats` | `20` | 私聊 / 群各最多扫描最近活跃的 N 个会话。 |
| `orcaQaCommand` | `""`（插件内置 `bridge/orca_qa.py`） | 系统问题问答命令；留空时插件把自身安装目录的 `bridge/orca_qa.py` 作为 `FEISHU_QA_SCRIPT` 传给桥，桥用 `python3` 调用（`--question/--asker/--source/--timeout/--json`），不依赖 `~/.local/bin/orca-qa` 或 bot home 脚本；填写自定义命令时优先使用它（兼容回退）。 |
| `qaPrompt` | `""` | 可选：覆盖内置 QA 提示词模板（支持占位符 `{asker}` `{source}` `{question}`；默认模板另支持 `{domain}` `{example}` `{kb_step}` `{docs_step}`）；对应 `FEISHU_QA_INSTRUCTION` / bridge-config `qa.instruction`。 |
| `qaPromptFile` | `""` | 可选：QA 提示词模板文件路径（`~` 可展开，相对路径按 bot home 解析）；对应 `FEISHU_QA_PROMPT_FILE` / bridge-config `qa.promptFile`。 |
| `qaDomain` | `""`（默认「内部系统」） | 可选：默认模板中的领域描述；对应 `FEISHU_QA_DOMAIN` / bridge-config `qa.domain`。 |
| `qaExample` | `""` | 可选：默认模板中「短名词短语也算相关」的示例；留空不出现具体示例；对应 `FEISHU_QA_EXAMPLE` / bridge-config `qa.example`。 |
| `autoSend.enabled` | `false` | autoSend 总开关（规则在桥内判定，不靠模型）。 |
| `autoSend.dryRun` | `false` | 观察模式：只记录 would auto send 并保留草稿通知，不实际发送。 |
| `autoSend.minConfidence` | `high` | 最低置信度：`high` / `medium` / `low`。 |
| `autoSend.allowedChats` | `""`（空=不允许自动发） | 允许自动发送的 chat_id 白名单，逗号分隔。也可在飞书里回复 bot「信任 <草稿号>」加入、回复「不信任 <草稿号\|群名\|chat_id>」移除（写入 `bridge-config.json` 的 `autoSend.allowedChats`；若 Settings 显式设置了该项则重启后以 Settings 为准）。 |
| `autoSend.denyKeywords` | `""` | 问题或答案命中任一关键词（逗号分隔，大小写不敏感）就不自动发。 |
| `autoSend.maxPerHour` | `5` | 最近 1 小时已自动发送数量上限，达到后转草稿通知。 |
| `reactionEmojis` | `OK,THUMBSUP,DONE,CHECK_MARK,WHITE_HEAVY_CHECK_MARK` | 草稿通知上视为「确认发送」的 reaction emoji_type（逗号分隔）。 |
| `draftStore` | `""`（`<botHome>/qa/drafts.json`） | 草稿库 JSON 路径；审计日志写在同一目录的 `audit.jsonl`。 |
| `stateDir` | `""`（`<botHome>/logs`） | 个人监听状态、游标与消费者状态文件目录。 |

> 新个人设置（以上从 `personalWatch.enabled` 起）在 Settings 里**显式修改过**才会通过环境变量传给桥；未设置时桥读取 `<botHome>/feishu/bridge-config.json` 的 `personalWatch` / `autoSend` / `reactions` / `qa` 段或使用默认值。这样本机可在 `bridge-config.json` 里维护个人策略，同时 Settings 仍能覆盖。所有 ID（ownerOpenId、白名单 chat_id、`skipPeerIds`）与路径都放在配置/自动识别中，仓库不含个人常量。

`<botHome>/feishu/bridge-config.json` 的完整可选结构（均可省略；不要提交到仓库）：

```json
{
  "ownerOpenId": "ou_...",
  "ownerChatId": "oc_...",
  "personalWatch": {
    "enabled": true,
    "pollSeconds": 60,
    "watchP2P": true,
    "watchGroups": true,
    "maxChats": 20,
    "skipPeerIds": ["ou_...（可选：排除的 agent/机器人私聊）"],
    "systemQuestionKeywords": ["系统", "平台", "接口", "...（可选：覆盖粗筛关键词）"]
  },
  "autoSend": {
    "enabled": false,
    "dryRun": true,
    "minConfidence": "high",
    "allowedChats": ["oc_..."],
    "denyKeywords": ["权限", "生产变更", "删除", "客户数据"],
    "maxPerHour": 5,
    "uncertainPhrases": ["不确定", "建议确认", "可能"]
  },
  "reactionEmojis": ["OK", "THUMBSUP", "DONE", "CHECK_MARK", "WHITE_HEAVY_CHECK_MARK"],
  "orcaQaTimeout": 180,
  "draftStore": "",
  "stateDir": "",
  "qa": {
    "docsRoot": "~/path/to/company/docs",
    "domain": "内部系统",
    "example": "",
    "instruction": "（可选）完整模板，支持 {asker}/{source}/{question} 等占位符",
    "promptFile": "（可选）模板文件路径，优先级见 README 说明"
  }
}
```

`markdown` 说明：`autoSend` 判定条件（全部满足才自动发）：`autoSend.enabled=true`、`confidence ≥ minConfidence`、`uncertain=false`、`sensitive=false`、`evidence` 非空、答案不含 `uncertainPhrases`（默认含「不确定/建议确认/可能/也许/大概/似乎/应该是/无法确定」等）、来源 chat_id 在 `allowedChats`（空=不允许）、未命中 `denyKeywords`、同一 chat 的问题/答案未重复发送、最近 1 小时自动发送数 `< maxPerHour`；`dryRun=true` 时只记录不发送。发送后以主人身份引用回复原消息，给主人发回执，并写审计日志（`<draftStore 目录>/audit.jsonl`，含 `auto_sent`、`confidence`、`evidence`、`reasons`）。

解析到或未解析到的值、来源（`手动设置` / `自动检测` / `topics.json` / `bridge-config.json` / `缓存` / `lark-cli 检测` / `环境变量` / `未解析` / `多个候选`）和错误提示都会出现在快照的 `settings.resolution` 与面板「运行状态」中。`botHome` 未解析时桥不启动：状态为 `blocked` / `blockedReason: "config"`，状态栏显示「飞书: 未配置」，面板提示去 Settings 填写 `botHome`（或让 `~/.orca/bots` 下只有一个桥脚本）。

worker 传给桥子进程的环境变量（不继承 worker 其它环境）：

```
FEISHU_AUTOMATION_ID, FEISHU_DEBOUNCE_SECONDS, FEISHU_OWNER_CHAT_ID,
FEISHU_OWNER_OPEN_ID, FEISHU_SWEEP_SECONDS, HOME, ORCA_CLI_COMMAND, PATH
# 显式设置过的个人设置才会附加：
FEISHU_PERSONAL_WATCH_ENABLED, FEISHU_POLL_SECONDS, FEISHU_WATCH_P2P,
FEISHU_WATCH_GROUPS, FEISHU_MAX_CHATS, FEISHU_ORCA_QA_COMMAND,
FEISHU_AUTO_SEND_ENABLED, FEISHU_AUTO_SEND_DRY_RUN,
FEISHU_AUTO_SEND_MIN_CONFIDENCE, FEISHU_AUTO_SEND_ALLOWED_CHATS,
FEISHU_AUTO_SEND_DENY_KEYWORDS, FEISHU_AUTO_SEND_MAX_PER_HOUR,
FEISHU_REACTION_EMOJIS, FEISHU_DRAFT_STORE, FEISHU_STATE_DIR
```

`bridge/feishu_bridge.py` 的 `BOT` / `HOME_CHAT` 等个人常量已删除；`OWNER_OPEN_ID` 取 `FEISHU_OWNER_OPEN_ID` → `bridge-config.json`；`OWNER_CHAT_ID` 取 `FEISHU_OWNER_CHAT_ID` → `bridge-config.json`（都没有则禁用补漏并写日志）；`AUTOMATION_ID` 取 `FEISHU_AUTOMATION_ID`（缺失时照旧入队并记录 `no FEISHU_AUTOMATION_ID set`）。

## 工作方式

```
Orca 插件 worker (Node, trusted-worker)
  ├─ 激活 / 设置变化：resolveSettings() 自动检测 botHome / ownerChatId / ownerOpenId / automationId
  ├─ 冲突检查（每 2s，只读）：launchctl print gui/<uid>/<launchdLabel>（仅配置了标签）
  │    + pgrep -f <botHome>/scripts/feishu_bridge.py
  ├─ manageBridge=true（默认）且配置完整、无冲突时 spawn：
  │    /usr/bin/python3 -I <botHome>/scripts/feishu_bridge.py
  │    env = 上面 8 个变量；独立进程组（detached）；
  │    stdout/stderr 追加到 <botHome>/logs/feishu-bridge.{out,err}.log
  │    异常退出按 1s→2s→4s→8s→16s→30s 退避重启；稳定运行 30s 后重置退避
  │    deactivate 时对进程组 SIGTERM→（500ms）→SIGKILL，连 lark-cli 消费进程一起退出
  ├─ 聊天记录（只读）：每 10s 及手动刷新时用 settings 的 PATH/HOME 调用
  │    lark-cli im +chat-messages-list --as bot --chat-id <ownerChatId>
  │      --order desc --page-size 30 --no-reactions（10s 超时；失败保留旧数据并显示错误）
  │    对最近最多 6 张图片用 lark-cli ... +messages-resources-download 下载到 /tmp 临时目录（30s 超时、并发 2），
  │    sips 缩放为 ≤480px JPEG 缩略图，写入插件根目录的 chat-images（安装版 `.git/chat-images/`，
  │    开发目录 `.orca/chat-images/`），快照中为插件相对路径，内存缓存，清理临时文件
  ├─ 个人助理状态（只读文件）：<stateDir>/feishu-personal-state.json、<draftStore>、
  │    <draftStore 目录>/audit.jsonl、错误日志尾部（筛选 error/failed/失败/错误/timeout/crash 行）
  ├─ 面板请求：bridge.status（可传 { refreshChat: true } 立即拉取聊天）/ bridge.restart；
  │    worker 在状态、文件或聊天变化时 post bridge.changed
  ├─ 命令：feishu-bridge.restart / feishu-bridge.show-status
  └─ 状态栏：bridge-status（飞书: 在线｜草稿 N / 离线 / 重连中 / 冲突 / 未配置）

桥进程（feishu_bridge.py + feishu_personal.py）
  ├─ receive 消费者：lark-cli event consume im.message.receive_v1 --as bot
  │    ├─ 主人文本命令（回复/发 <id>/取消 <id>/草稿/看 <id> / 信任 <id> / 不信任 <草稿号|群名|chat_id> / 白名单 / 开启自动发送 / 关闭自动发送）
  │    │    → 直接处理并 bot 回主人，不写队列；白名单/开关命令写回 bridge-config.json 并更新状态文件
  │    └─ 其余消息 → 队列 JSON → orca automations run（原有分拣/主题路由不变）
  ├─ reaction 消费者：lark-cli event consume im.message.reaction.created_v1 --as bot
  │    仅 owner + reactionEmojis + 匹配 pending 草稿的 notify_message_id → 秒级以主人身份引用回复（幂等）+ 回执
  ├─ 个人监听线程（personalWatch.enabled=true 时）：每 pollSeconds 用 user 身份扫描
  │    最近活跃真人 p2p + 群里 @ 主人（mentions 含 owner open_id，不算 @所有人）
  │    → 粗筛：私聊需「系统关键词 + 问句标记」；群里 @ 主人只要命中任一系统关键词就交 QA（短句如「teleops系统架构」也放行）
  │    → 内置 bridge/orca_qa.py --json（FEISHU_QA_SCRIPT，按插件安装目录解析；QA relevant 判定宽松）
  │    → 生成草稿 qa/drafts.json（含来源会话 external 标记）→ autoSend 规则判定（external=true 恒 false，原因 external_chat）
  │      → 自动回复+回执+审计 或 草稿通知（附 notify_message_id）；外部会话确认时只提示手动复制，不调用 user 发送
  │    → 跳过原因（coarse_filter / qa_not_relevant + would_draft）写入日志、审计与 logs/feishu-personal-state.json
  ├─ 断线补漏线程（原有，不变）
  └─ 心跳/状态文件：logs/feishu-personal-state.json（消费者在线、上次扫描、游标、错误、autoSend 实际策略）
```

面板每个区块都是可点击折叠的 `Collapsible`（标题本身是原生按钮，带 `aria-expanded`，可 Tab 聚焦、Enter/空格展开/折叠；折叠状态保存在面板本次运行的 atom 中，重载后恢复默认），标题栏始终显示一行摘要：

- **运行状态**（默认展开）：状态/PID/重启次数/上次退出/下次自动重启/launchd/外部进程/管理开关/解析后的设置与来源（botHome、脚本、ownerChatId、ownerOpenId、自动化 ID、HOME、PATH）；摘要如 `在线 · pid 12345 · 重启 0 次`。
- **桥日志尾部**（默认折叠）：`feishu-bridge.log` 尾部（最多约 8 KiB / 60 行，新的在前、最新的在最上方）；摘要如 `66.9 KiB · 更新于 22:33`。
- **补漏线程状态**（默认折叠）：`feishu-bridge-sweep.json` 摘要；摘要如 `正常 · last_check 4 秒前`。
- **主题**（默认折叠）：`topics.json` 概况（总数/活跃/归档/updated_at + 最近活跃主题）；摘要如 `共 3 个 · 活跃 2 · 归档 1`。
- **事件消费者（receive / reaction）**（默认折叠）：两个 `lark-cli event consume` 子进程状态、pid、最近错误；摘要如 `2/2 在线 · receive 在线 · reaction 在线`。
- **个人监听与草稿**（默认折叠）：监听开关/游标/上次扫描/扫描会话数/新消息/跳过（含 would_draft 数）/新建草稿/自动发/心跳/配置/最近错误/最近跳过（原因、发送人、问题、详情） + 待发草稿列表 + 最近草稿/发送记录（外部来源草稿带 `external` 标记）；摘要如 `监听开启 · 上次扫描 ... · 待发 1 · 已自动发 0`。
- **autoSend 与白名单**（默认折叠）：开关、dryRun、最低置信度、allowedChats、denyKeywords、每小时已发/剩余、确认 reaction 列表；摘要如 `开启 · dryRun · 最低 high · 白名单 1 · 本小时 0/5`。
- **发送审计 (qa/audit.jsonl)**（默认折叠）：审计日志尾部（新的在前）；摘要如 `512 B · 更新于 21:29`。
- **错误日志尾部**（默认折叠）：从 `feishu-bridge.log` 筛选的错误/失败行（最多 30 行）；摘要如 `2 条错误` 或 `暂无错误`。
- **飞书聊天记录**（默认展开）：主人与机器人的私聊最近消息（只读，含图片缩略图；最新的在最上方）；摘要如 `30 条 · 更新于 21:29`。
- 顶部有「重启桥」「刷新」（刷新状态/文件快照），聊天区块内另有「刷新聊天」（手动触发聊天与图片刷新）。

## 机器人入口指令（桥直接处理，不进分拣器）

主人在飞书里发给 bot 的文本若匹配下列指令，桥会直接处理并以 bot 身份在同一个会话回执，不写队列、不触发起「飞书消息处理」分拣器：

| 指令 | 作用 |
|---|---|
| `回复` / `发` / `回` / `发送` / `发吧` / `回吧` / `回复吧` / `好` / `好的` / `可以` / `ok` / `确认` | 以主人身份发送最新一条 pending 草稿；多条时回执提醒剩余草稿号 |
| `发 <id>` / `发送 <id>` / `回 <id>` | 发送指定草稿（幂等，已发过不会重发） |
| `取消 <id>` | 作废 pending 草稿 |
| `草稿` / `待发` | 列出 pending 草稿 |
| `看 <id>` | 查看草稿问题、建议回复、依据与置信度 |
| `信任 <草稿号>` | 把该草稿的来源会话（chat_id，私聊/群均支持）加入 `autoSend.allowedChats` 并写回 `<botHome>/feishu/bridge-config.json`；回执显示「已信任 <群名/私聊：某人>」及当前 `autoSend dryRun=true/false`，dryRun 时提示回复「开启自动发送」 |
| `不信任 <草稿号\|群名\|chat_id>` | 从 `autoSend.allowedChats` 移除（按草稿号找 chat_id，或直接匹配 chat_id / 群名） |
| `白名单` | 列出当前 `allowedChats`（名称 + chat_id）及 `autoSend.enabled/dryRun/minConfidence/maxPerHour` |
| `开启自动发送` | 仅当白名单非空时允许：设 `autoSend.enabled=true`、`dryRun=false`；白名单为空时回执提示先「信任 <草稿号>」 |
| `关闭自动发送` | 设 `autoSend.enabled=false`、`dryRun=true`（回到只发草稿通知、人工确认） |

草稿通知 footer 也会提示：`回复「信任 <id>」以后这个会话可自动发高置信答案。` 白名单/开关命令的运行时变更同时写入状态文件 `logs/feishu-personal-state.json` 的 `autoSend`，面板「autoSend 与白名单」会随即刷新；若在插件 Settings 里显式设置过 `autoSend.allowedChats` / `autoSend.enabled` / `autoSend.dryRun`，环境变量优先于配置文件（重启后以 Settings 为准），因此日常用 bot 指令维护白名单时建议保持这些 Settings 未显式修改。

## 飞书聊天记录与图片缩略图（只读）

- **只读且本地**：面板自身不做任何网络请求；worker 用现有 `lark-cli` 二进制（与 Python 桥同一个）执行
  `lark-cli im +chat-messages-list --as bot --chat-id <ownerChatId> --order desc --page-size 30 --no-reactions`，
  环境只传 `PATH`/`HOME`（来自设置解析），10 秒超时；不写 bot home、不发送/修改消息。
- **快照归一化**：最多 30 条未删除消息（按时间从新到旧，最新的在最前），每条 `{ messageId, time, sender, kind, text, isReply, images }`：
  `sender` 为 `owner` / `bot` / 显示名；`kind` 为 `text` / `post` / `other`；控制字符被剥离、空白折叠、正文截断到 500 字符。
- **图片**：
  - 识别 `![Image](img_...)`、`[Image: img_...]` 以及 image/post 消息里的 `img_...` key（过短的 `img_v3_…` 文本不会误触发）；图片标记从正文中移除，图片 + 文字的消息保留文字。
  - 对最近最多 6 张图片（每条消息最多 4 张），worker 执行
    `lark-cli im +messages-resources-download --as bot --message-id <mid> --file-key <key> --type image --output /tmp/orca-feishu-chat-XXXXXX/image.bin`（30s 超时，并发上限 2；`lark-cli` 只允许写到 cwd、`/tmp`、`~/files`，macOS 的 `os.tmpdir()` 在 `/var/folders` 不在白名单，因此固定用 `/tmp` 下 `mkdtemp` 临时目录），再用 macOS 自带
    `sips -Z 480 -s format jpeg -s formatOptions 60 --out <thumb> <in>` 生成缩略图；超限时依次降低 JPEG 质量/边长，仍超限则跳过。
  - **缩略图文件与路径**：worker 按 `path.resolve(dirname(fileURLToPath(import.meta.url)), '..')` 得到插件根目录（安装后在 `~/Library/Application Support/orca/plugins/local.feishu-bridge/<hash>/`，即 `src/worker.ts` 的上一级）。Orca 的 `Image` 只接受插件内相对路径（拒绝 `data:` URI），而且 Orca 会在打开面板和启动 worker 前对插件目录做内容哈希校验（`hashPluginTree` 只跳过根目录的 `.git`），所以：
    - **安装版插件**（根目录没有真实 Git 元数据）：写到 `<pluginRoot>/.git/chat-images/<sha1(messageId:fileKey)>.jpg`，快照 `src` 为 `.git/chat-images/<sha1>.jpg`；根 `.git` 条目被内容哈希跳过，新增缩略图不会破坏插件完整性校验。
    - **开发目录**（根目录的 `.git` 是文件，或是包含 `HEAD` 的目录）：写到 `<pluginRoot>/.orca/chat-images/<sha1>.jpg`，`src` 为 `.orca/chat-images/<sha1>.jpg`，避免动到仓库真正的 `.git`（`.orca/`、`.git/` 都在开发哈希/文件监听忽略列表里）。
    - 写入前校验文件名（40 位十六进制 + `.jpg`）并用 `realpath` 确认目标目录仍在插件根目录内；`mkdir -p` 后先写同目录临时文件再 `rename` 原子替换；任何写入失败都回退为 `[图片：保存失败]` 文字占位。
    - 每次快照后清理我们自己的 `chat-images` 目录：保留当前快照引用的文件 + 最近 30 个文件（按 mtime），更旧的删除；非本插件命名的文件不动。
  - **渲染**：面板用 Orca components 的 `Image` 组件渲染每个有 `src` 的图片：`<Image src={src} alt="图片" size="md" fit="contain" rounded />`（宿主机从插件根目录读取 JPEG 并做文件头检查，单张上限 8 MiB，本插件缩略图原始大小上限 512 KiB）；无 `src` 时显示 `[图片]` / `[图片：原因]`（如 `下载失败`、`图片过大`、`缩略图生成失败`、`保存失败`）。
  - 缩略图按 `messageId:fileKey` 缓存在 worker 内存，10s 列表刷新不会重复下载；缓存命中时会检查对应文件是否存在（更新/重装插件会换根目录或清空），缺失则重新生成；下载超时失败 15 秒后重试，其他失败 60 秒后重试；下载临时目录每次删除；图片字节/消息正文不写插件日志。
- **刷新节奏**：worker 存活时每 10 秒刷新一次（`CHAT_REFRESH_MS`），也可点区块内「刷新聊天」立即刷新（`bridge.status` 传 `{ refreshChat: true }`）。
- **失败容忍**：超时/退出码/JSON 无效/`ok=false` 等只在面板显示一行安全错误（如 `刷新聊天失败：lark-cli 超时（10 秒）`），保留上一次成功的消息、图片与 `fetchedAt`；错误文本不含 stdout/stderr、消息正文或凭据。
- **样式**：时间 + 发送者 + 正文的聊天气泡式行；主人右对齐（muted 主题色）、机器人左对齐（accent 主题色 + 边框），仅使用主题变量，无硬编码颜色。

## 共享文件锁与 feishu_store.py（与微信桥共用 topics.json / chat-context.md）

飞书桥和自研微信桥共用 `<botHome>/feishu/topics.json` 与 `<botHome>/feishu/chat-context.md`。微信桥所有写操作都走「文件锁 + 锁内重读合并 + 原子替换」；飞书侧的分拣器/主题会话也改为调用同一个锁协议的独立小工具 `bridge/feishu_store.py`（仅 Python 标准库，不 import、不调用微信桥的 CLI/插件）。两边只通过共享文件与同一把锁协作。

**锁协议（与微信桥 `src/lock.ts` / `bin/wechat-bridge.mjs` 逐字兼容）**：

- 锁文件为 `<目标文件>.lock`（即 `topics.json.lock`、`chat-context.md.lock`）；
- 用 `O_CREAT|O_EXCL|O_WRONLY` 创建（权限 `0600`），内容为 `{"pid": <pid>, "at": <ms>}`（紧凑 JSON，无空格）；
- 拿不到锁时每约 `8ms` 重试，默认 `3s` 超时（抛错退出，不写文件）；
- 锁文件 mtime 超过 `30s` 视为残留锁，删除后重试；
- 持锁期间：重新读取文件 → 在内存合并修改 → 同目录临时文件写入 → `os.replace` 原子替换 → `chmod 0600`；释放时 `unlink` 锁文件；
- 读取永不拿锁、不写文件；所有未知字段（如 `channels`、`wechat_user_ids`、`feishu_chat_ids` 及任意附加字段）都会保留。

**工具用法**（与微信桥 CLI 子命令等价）：

```sh
python3 <BOT_HOME>/scripts/feishu_store.py topics list [--file <topics.json>]
python3 <BOT_HOME>/scripts/feishu_store.py topics touch --slug <slug> [--channel feishu] [--user <id>] [--file <topics.json>]
python3 <BOT_HOME>/scripts/feishu_store.py topics upsert --slug <slug> [--name <名称>] [--chat-id <chat_id>] \
  [--feishu-chat-id <oc_...>]... [--feishu-chat-ids "oc_a,oc_b"] [--summary <摘要>] [--keywords "a,b,c"] \
  [--archived true|false] [--channel feishu] [--user <id>] [--file <topics.json>]
python3 <BOT_HOME>/scripts/feishu_store.py context append --topic <主题名> \
  (--question <文本>|--question-file <文件>) (--answer <文本>|--answer-file <文件>) \
  [--max-lines 20] [--file <chat-context.md>]
```

- `topics list` 输出与微信桥 CLI 相同的 JSON 摘要（`file/exists/error/updated_at/sticky_seconds/topics[]`）；`touch` 只更新 `last_active`（slug 不存在时退出码 1、不改文件）；`upsert` 新建或按 slug 合并（`slug/name/chat-id/summary/keywords/archived/channel`，另有飞书侧扩展 `--feishu-chat-id`/`--feishu-chat-ids` 用于维护 `feishu_chat_ids`），重复执行不产生重复主题；`context append` 生成与现有格式一致的一行 `- YYYY-MM-DD HH:MM [主题] 用户：… ／ 我：…`（问题 ≤50 字、回答 ≤80 字、主题 ≤24 字，超出加 `…`），保留文件头部的 HTML 注释，只保留最后 20 行（`--max-lines` 可调）。
- 路径覆盖优先级：`--file` → `--bot-home` → 环境变量 `FEISHU_TOPICS_FILE` / `FEISHU_CHAT_CONTEXT_FILE` → 环境变量 `FEISHU_BOT_HOME`（其下 `feishu/`）→ 默认 `~/.orca/bots/github/feishu/...`。
- `templates/feishu-sorter-prompt.md` 已改为在新建主题、关闭会话重开、更新 `last_active`、追加 `chat-context.md`、归档主题时调用 `python3 <BOT_HOME>/scripts/feishu_store.py ...`，不再让分拣器/主题会话直接编辑或 `tail`/`mv` 这两个文件。

**部署（仓库之外）**：

1. `cp bridge/feishu_store.py <BOT_HOME>/scripts/feishu_store.py`（与 `feishu_bridge.py` 同目录）。
2. 把线上自动化「飞书消息处理」的 prompt 更新为 `templates/feishu-sorter-prompt.md` 替换 `<BOT_HOME>`/`<BOT_NAME>` 后的文本（例如 `orca automations edit <automation-id> --prompt "$(cat /tmp/prompt.txt)" --json`）。改前先把原 prompt 备份到 `/tmp/`：
   `orca automations show <automation-id> --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["automation"]["prompt"], end="")' > /tmp/feishu-sorter-prompt-backup.txt`。
3. 已存在的主题会话会在下一次 handoff 时收到新的「用 feishu_store.py」指令；无需迁移数据，文件格式不变。

**回滚**：

1. 把备份的 prompt 写回自动化：`orca automations edit <automation-id> --prompt "$(cat /tmp/feishu-sorter-prompt-backup.txt)" --json`。
2. 可保留或删除 `<BOT_HOME>/scripts/feishu_store.py`；它只按原格式读写 `topics.json` / `chat-context.md`，不引入额外状态文件，回滚无需数据迁移。
3. 回滚后飞书侧恢复直接编辑文件，会重新失去与微信桥的写互斥；共享文件若曾被微信桥并发写过，建议先检查 JSON 完整性（`python3 -m json.tool <BOT_HOME>/feishu/topics.json`）。

## 安全设计（避免两条桥抢同一个飞书长连接）

1. **默认接管，显式可退出**：`manageBridge` 默认 `true`；`normalizeSettings` 只在设置被显式写成布尔 `false` 时关闭。设为 `false` 时退回纯观察模式（读取日志/状态、探测 launchd，不 spawn）。
2. **配置先于启动**：`botHome` 未解析时不 spawn，状态 `blocked` / `config`，提示去 Settings 填写。
3. **冲突即拒绝启动**：`manageBridge=true` 时，每 2 秒和每次手动重启前都会：
   - 若配置了 `launchdLabel`：`launchctl print gui/<uid>/<launchdLabel>` 检查服务是否已加载（已加载或检查失败都视为冲突）；
   - `pgrep -f <botHome>/scripts/feishu_bridge.py` 检查是否有非本插件子进程的桥进程（即使不配 `launchdLabel`，launchd 拉起的桥进程也会被这项拦住）。
   任一命中 → 状态 `blocked`（面板/状态栏显示冲突，重启按钮禁用），不 spawn。
4. **有冲突时让出**：若 launchd 在插件子进程运行期间被重新加载，或出现其他桥进程，插件在下一轮检测（≤2s）停止**自己的**子进程，让位于外部桥。
5. **绝不操作 launchd**：插件不调用 `launchctl bootstrap/bootout/kickstart`，也不停/重启 launchd 服务；切换和回滚由人执行。
6. **干净退出**：`deactivate` 时对子进程所在进程组发 SIGTERM（500ms 后 SIGKILL），Python 桥和它启动的 `lark-cli event consume` 一起退出，避免残留消费者。
7. **不写 bot home**：插件只读 `logs/feishu-bridge.log`、`logs/feishu-bridge-sweep.json`、`feishu/topics.json`、`feishu/bridge-config.json`；仅当 `manageBridge` 开启且无冲突时由子进程按原有逻辑写队列/日志，以及父进程把 Python 的 stdout/stderr 追加到原有的 `logs/feishu-bridge.{out,err}.log`。聊天缩略图只写入插件根目录内的 `.git/chat-images/`（安装版，被 Orca 内容哈希跳过）或 `.orca/chat-images/`（开发目录），下载临时目录 `/tmp/orca-feishu-chat-*` 随即删除。
8. **聊天记录只读且不落日志**：消息正文仅存在 worker 内存快照并推给面板，不写插件日志（日志只记录安全错误文本，如 `chat refresh failed: lark-cli 超时（10 秒）`）；缩略图写入插件根目录的有界 `chat-images` 目录（仅当前快照与最近 30 个文件）；面板不联网、不调用任何网络 API。能力只有 `settings:own` + `storage:own`（通过 Node 子进程调用 `lark-cli`/`orca`/`sips`，与 supervisor 一致）。

## 开发与验证

```sh
cd /path/to/orca-feishu-bridge

python3 -I -m py_compile bridge/feishu_bridge.py bridge/feishu_personal.py bridge/orca_qa.py bridge/feishu_store.py
python3 -I bridge/test_feishu_personal.py # 个人助理/autoSend/指令/reaction/扫描/orca-qa 解析单测（仅标准库 unittest）
python3 -I bridge/test_feishu_store.py    # feishu_store 单测（锁/超时/残留锁/原子写/20 行/字段保留）
orca plugin types . --json      # 生成 .orca/types（已 gitignore）
orca plugin validate . --json   # 应 ok: true，valid: true
orca plugin test . --json       # node:test 套件（72 个用例）
orca plugin check . --json      # 渲染 7 个面板场景 + 挂载 worker，应 exit 0、无 warnings
orca plugin inspect . --json    # 看贡献项与所需权限（只读）
npx --yes -p typescript tsc -p .  # 可选类型检查（仓库不提交 node_modules）
```

2026-12-30（0.6.4）本机结果：`orca plugin validate . --json` ok（version 0.6.4）；`orca plugin test . --json` 76 passed / 0 failed；`orca plugin check . --json` 7 个场景 exit 0、0 issues / 0 warnings；`python3 -I bridge/test_feishu_personal.py` 38 passed（新增 QA prompt 配置/环境变量透传、默认模板通用性与占位符渲染、自定义 instruction/domain/example、promptFile 环境与 bridge-config、配置优先级测试）；`bridge/test_feishu_store.py` 26 passed；`tsc -p .` 通过。真机验证：本机 `bridge-config.json` 配 `qa.domain=公司内部系统`、`docsRoot`，安装的 `local.feishu-bridge` 0.6.4 从插件安装目录运行 `bridge/orca_qa.py`，生成的 instruction 含「公司内部系统」且不含 `teleops` 示例、占位符全部渲染；两个 event consumer 在线、个人监听扫描 40 个会话正常；同时日志可见 0.6.3 已对真实外部群草稿 `1ccd` 的 reaction 返回 `external_blocked`（未调用 user 发送）。

2026-12-30（0.6.3）本机结果：`orca plugin validate . --json` ok（version 0.6.3）；`orca plugin test . --json` 75 passed / 0 failed；`orca plugin check . --json` 7 个场景 exit 0、0 issues / 0 warnings；`python3 -I bridge/test_feishu_personal.py` 34 passed（新增：external 会话标记扫描、外部草稿 autoSend=false/external_chat、外部草稿 reaction/指令不调用 user 发送并回执手动复制、旧草稿 chat-list 补查 external、非外部 reaction 仍秒发、面板/文件快照 external 字段）；`bridge/test_feishu_store.py` 26 passed；`tsc -p .` 通过。真机验证：`local.feishu-bridge` 0.6.3 重启后两个 consumer 在线、个人监听正常；`lark-cli +chat-list` 确认「小智的课题」`external=true`；已存在的 pending 草稿 `107e` / `2f9a` 已补写 `external`（true/false）；在临时副本上用真实草稿 `107e` 模拟确认发送：`evaluate_auto_send` 返回 `auto_send=false` 且含 `external_chat`，`send_draft` 返回 blocked 并置状态 `manual`/`blocked_reason=external_chat`、写 `external_blocked` 审计、未调用 user 身份发送，回执包含「这是外部群/外部会话，飞书不允许应用以你的身份发消息，请手动复制草稿回复」及草稿正文。

2026-12-30（0.6.2）本机结果：`orca plugin validate . --json` ok（version 0.6.2）；`orca plugin test . --json` 74 passed / 0 failed；`orca plugin check . --json` 7 个场景 exit 0、0 issues / 0 warnings；`python3 -I bridge/test_feishu_personal.py` 27 passed（新增：插件内置 orca_qa.py 路径解析与 PATH 无 orca-qa 运行、其他租户同名账号 @ 不被当自己过滤、群短问题「teleops系统架构」走 QA/草稿、QA not relevant 记 lastSkip/recentSkips/wouldDrafts、私聊粗筛保留）；`bridge/test_feishu_store.py` 26 passed；`tsc -p .` 通过。真机验证：`local.feishu-bridge` 0.6.2 重启后 `ps eww` 显示桥子进程 `FEISHU_QA_SCRIPT=<插件安装目录>/bridge/orca_qa.py`、无 `FEISHU_ORCA_QA_COMMAND`；`lark-cli event status` 两个 consumer 在线、个人监听正常扫描 40 个会话；本机 `bridge-config.json` 已移除 `orcaQaCommand` 与 `qa.kbSearchCommand`（仅保留 `qa.docsRoot`）；在 PATH 无 `orca-qa` 下通过内置 `bridge/orca_qa.py` 实测 `teleops 的抽检包和人工质检有什么区别？` 返回 `confidence=high`，`teleops系统架构` 返回 `relevant=true / confidence=high`；`qa/config.json` 仍只有 `chat_id` / `terminal_handle`。

2026-12-30（0.6.1）本机结果：`orca plugin validate . --json` ok（version 0.6.1）；`orca plugin test . --json` 72 passed / 0 failed；`orca plugin check . --json` 7 个场景 exit 0、0 issues / 0 warnings；`python3 -I bridge/test_feishu_personal.py` 21 passed（新增「信任/不信任/白名单/开启自动发送/关闭自动发送」解析、持久化、回执、状态文件与通知 footer 用例）；`python3 -I bridge/test_feishu_store.py` 26 passed；`tsc -p .` 通过；本机重启后 `lark-cli event status` 两个 consumer 在线、个人监听扫描正常。

2026-12-30（0.6.0）本机结果：`orca plugin validate . --json` ok（version 0.6.0）；`orca plugin test . --json` 72 passed / 0 failed；`orca plugin check . --json` 7 个场景 exit 0、0 issues / 0 warnings；`python3 -I bridge/test_feishu_personal.py` 19 passed（配置合并、指令解析、autoSend 规则、reaction 幂等、草稿指令、dryRun/autoSend 审计、扫描过滤、orca_qa 结构化/纯文本回退）；`python3 -I bridge/test_feishu_store.py` 26 passed；`tsc -p .` 通过。真机验证：插件托管桥启动后 `lark-cli event status` 显示 `im.message.receive_v1` 与 `im.message.reaction.created_v1` 两个 consumer 在线（Active consumers: 2）；个人监听线程按 60s 周期扫描（`scannedChats=40`，游标持久化，无错误）；`orca-qa --json` 对高置信样例返回 `confidence=high / evidence 非空 / uncertain=false / sensitive=false`，对敏感样例返回 `sensitive=true / uncertain=true / evidence=[]`；dryRun 判定高置信样例为 `would_auto_send=true, auto_send=false`，low/敏感/含不确定措辞样本均为 false。

2026-12-22（0.5.2）本机结果：`validate` ok（version 0.5.2）；`test` 68 passed / 0 failed（含聊天归一化改为最新在前、最近 30 条选择、缩略图取最新 6 张与面板顺序断言等原有用例）；`check` 7 个场景（`running` / `launchdBlocked` / `disabledOffline` / `backoff` / `botHomeMissing` / `chatError` / `loadError`）exit 0、无 issues/warnings（场景中的 `Image` 显示占位图）；`tsc -p .` 通过。0.5.0 起未执行 `dev load`/`install` 或 `orca plugin shot`（需要隐藏/最小化 Orca 窗口），因此真实面板里 JPEG 的显示由宿主 `plugins:panelImage` 逻辑保证：`isPluginDeclarativeImagePath`、`readContainedPluginArtifactBytes`、JPEG 文件头检查均接受上述路径与 sips 输出。

2026-12-26（0.5.3）本机结果：`orca plugin validate . --json` ok（version 0.5.3）；`orca plugin test . --json` 68 passed / 0 failed；`python3 -I bridge/test_feishu_store.py` 26 passed / 0 failed（锁互斥/超时/残留锁/原子写/字段保留/只保留 20 行/路径覆盖/并发写不丢更新）；与微信桥 CLI 实测（临时文件）：互相尊重对方锁（飞书侧 3s 超时、微信侧 5s 超时）、双方都能接管 >30s 残留锁、16 个混合并发 upsert 0 丢更新、10 个混合并发 context append 全部保留且头部注释/无锁残留、`context append` 输出行逐字一致。

## 从旧版本升级 / 重新安装注意

- 0.6.4：QA 提示词不再硬编码在 `bridge/orca_qa.py`，改为模板（默认通用，不含具体公司/系统名/示例）。可用 `bridge-config.json` 的 `qa.instruction` / `qa.promptFile` / `qa.domain` / `qa.example` 或环境变量 `FEISHU_QA_INSTRUCTION` / `FEISHU_QA_PROMPT_FILE` / `FEISHU_QA_DOMAIN` / `FEISHU_QA_EXAMPLE` 覆盖；插件 Settings 新增 `qaPrompt` / `qaPromptFile` / `qaDomain` / `qaExample` 并透传给桥/qa 脚本。模板占位符 `{asker}` `{source}` `{question}` 保持，CLI 参数 `--question/--asker/--source/--timeout/--json` 不变。本机可在 `<botHome>/feishu/bridge-config.json` 的 `qa` 段保留自己的 `docsRoot` 与 `domain`（如「公司内部系统」）而不必硬编码示例；README 新增「依赖」章节区分最小可用与完整个人助理。
- 0.6.3：监听/建档时从 `lark-cli +chat-list` 的 `external` 字段记录来源会话是否外部；外部群/外部会话的草稿 `autoSend` 恒为 false（原因 `external_chat`），点 👍/`回复`/`发` 等确认指令不再调用 user 身份发送（避免 230027 `user_unauthorized`），改为回执「这是外部群/外部会话，飞书不允许应用以你的身份发消息，请手动复制草稿回复」并附草稿内容，草稿状态标 `manual`（重试仍返回手动复制回执）；旧草稿缺 `external` 字段时发送前会用 `+chat-list` 补查，遇到 230027 也会转为 `manual` 并记录 `external_blocked` 审计；面板草稿列表显示 `external` 标记。非外部会话保持现有 reaction/指令秒发行为。
- 0.6.2：桥不再调用 `~/.local/bin/orca-qa` 或 `scripts/orca_qa.py`；插件把自身安装目录的 `bridge/orca_qa.py` 作为 `FEISHU_QA_SCRIPT` 传给桥（python3 调用），默认 `orcaQaCommand` 改为留空走内置脚本。`qa/config.json` 只保留 `chat_id` / `terminal_handle` 两个会话状态（由内置脚本自动创建/维护）；`kbSearchCommand` 默认留空（只查 `docsRoot` 目录，不再默认执行 `scripts/kb_search.py`）。本机升级需：同步 `bridge/feishu_bridge.py` 与 `bridge/feishu_personal.py` 到 `<botHome>/scripts/`、更新插件（会重启桥），并把 `bridge-config.json` 里的 `orcaQaCommand` / `qa.kbSearchCommand` 等外部 scripts 指向删掉（保留 `qa.docsRoot` 即可）。群里 @ 主人的短问题命中任一系统关键词即交 QA（私聊仍保留关键词+问句粗筛）；QA 返回 not relevant 时会在日志/审计/状态的 `lastSkip`、`recentSkips`、`wouldDrafts` 中记录原因并标记 `would_draft`。
- 0.6.1：桥新增白名单/自动发送入口指令（`信任 <草稿号>`、`不信任 <草稿号|群名|chat_id>`、`白名单`、`开启自动发送`、`关闭自动发送`），草稿通知 footer 增加「回复『信任 <id>』以后这个会话可自动发高置信答案」；白名单与开关写回 `<botHome>/feishu/bridge-config.json` 的 `autoSend` 并同步状态文件。升级只需把 `bridge/feishu_bridge.py` 与 `bridge/feishu_personal.py` 复制到 `<botHome>/scripts/`（建议备份旧版）并重启插件桥。配置里允许的 `allowedChats` 仍是通用 chat_id 列表，无新个人常量。
- 0.6.0：新增 `bridge/feishu_personal.py` 与 `bridge/orca_qa.py`（结构化输出）。升级时需把这两个文件和更新后的 `bridge/feishu_bridge.py` 复制到 `<botHome>/scripts/`（建议先备份旧版，如 `feishu_bridge.py.bak-0.5.3`、`orca_qa.py.bak-0.5.3`），保持 `~/.local/bin/orca-qa` 指向 `scripts/orca_qa.py`。新增能力默认关闭；在 `<botHome>/feishu/bridge-config.json` 写入 `personalWatch` / `autoSend`（或 Settings 显式设置）后桥自动接管：
  - 旧的轮询 automation（如「飞书私聊/群@系统问题感知」「草稿 reaction 确认」）可停用/删除；桥内已接管私聊/群@ 监听、草稿与 reaction 确认，避免重复通知/重复发送。
  - 自动化「飞书消息处理」prompt 顶部的「特别指令」（回复/发/取消/草稿/看）已搬进桥，建议按 `templates/feishu-sorter-prompt.md` 移除该段（桥直接处理这些指令，不再写队列）。
  - 旧脚本 `feishu_dm_poll.py` / `feishu_dm_draft.py` / `feishu_dm_reaction.py` 可保留备用，但确认桥接管后不应再被 automation 调用。
  - 回滚：停用本插件后恢复旧版脚本（`cp feishu_bridge.py.bak-0.5.3 scripts/feishu_bridge.py`），重新启用旧 automation 与其 prompt。
- 0.5.3：飞书侧写 `topics.json` / `chat-context.md` 改为调用 `scripts/feishu_store.py`（与微信桥同款文件锁 + 锁内重读合并 + 原子替换）。升级时需把 `bridge/feishu_store.py` 复制到 `<botHome>/scripts/feishu_store.py`，并用 `templates/feishu-sorter-prompt.md` 更新线上自动化「飞书消息处理」的 prompt；未更新 prompt 前旧指令仍可用，但飞书侧会退回无锁直接写。回滚与备份见上文「共享文件锁与 feishu_store.py」。
- 0.5.2 调整聊天记录顺序：快照改为最新在前（取最近 30 条后保持从新到旧），面板顶部显示最新消息，与日志尾部一致；此前按时间从旧到新，打开面板时先看到较早消息。
- 0.5.1 调整聊天图片下载：单张下载超时从 10 秒提高到 30 秒、并发从 3 降到 2，下载超时失败 15 秒后重试（其他失败仍 60 秒后重试），解决首次刷新多张大图/慢图大量超时、要等一分钟才补齐的问题。
- 0.5.0 修复聊天图片只显示 alt 文字「图片」的问题：`Image`/`Markdown` 都不渲染 `data:` URI，改为把缩略图写成插件内 JPEG 文件（安装版 `.git/chat-images/`，开发目录 `.orca/chat-images/`）并用 `Image` 组件渲染；重新安装后旧根目录里的缩略图不会迁移，新 worker 会自动重新下载生成。
- 0.4.0 把设置默认值改为通用空值并自动检测（0.2.0 起 `manageBridge` 默认为 `true`）。如果旧版本在 Orca Settings 里**显式保存过**某些个人值（如 `botHome`、`ownerChatId`、`launchdLabel`），新版本会继续沿用这些显式值；没有手动改过的项则走自动检测。
- 0.4.0 给子进程新增 `FEISHU_OWNER_OPEN_ID`；旧版插件（如 0.3.0）只传 `FEISHU_OWNER_CHAT_ID` 等变量，所以升级桥脚本时请在 `<botHome>/feishu/bridge-config.json` 写入 `ownerOpenId`（可选 `ownerChatId`）作为回退。升级主机时建议先备份旧脚本（如 `scripts/feishu_bridge.py.bak-0.3.0`）再写入 `bridge/feishu_bridge.py`。
- **审批指纹会变化**：版本、文件内容或权限变化后，从同目录重新安装/更新需要新的 `--approve <fingerprint>`（`orca plugin install` 会返回 `approval_required`）。不要猜指纹。
- `launchdLabel` 默认改为空：若你仍在使用 launchd 托管飞书桥，建议在 Settings 填入 plist 的 label 以获得明确提示；即使留空，另一个 `feishu_bridge.py` 进程也会由 `pgrep` 检测到并阻止双开。
- 重新安装/更新会重启插件 worker（`deactivate` 停止旧子进程、新 worker 重新解析设置并启动桥）；期间 `pgrep` 冲突保护会阻止误启动第二条长连接。请预留几秒并查看面板/日志确认新桥启动。

## 切换步骤：launchd → 插件托管

1. 确认当前状态（插件不会替你操作 launchd）：

   ```sh
   launchctl print gui/$(id -u)/<launchd-label> | head -20   # 例如 com.example.feishu-bridge
   pgrep -fl feishu_bridge.py
   ```

2. 安装并启用插件（`manageBridge` 默认 `true`）。若 launchd 仍在运行，面板显示「未启动 · launchd 服务仍在加载」或「检测到其他桥进程」，状态栏 `飞书: 冲突`，不会双开。
3. 停掉 launchd 服务（由人执行）：

   ```sh
   launchctl bootout gui/$(id -u)/<launchd-label>
   launchctl print gui/$(id -u)/<launchd-label>   # 应失败/找不到服务
   pgrep -fl feishu_bridge.py                      # 应无输出
   ```

   > 注意：若 plist 有 `KeepAlive=true`，`launchctl kill` 会被 launchd 重新拉起；要停就用 `bootout`。

4. 等约 2 秒，worker 检测到冲突消失后自动 spawn：状态栏从「飞书: 冲突」变为「飞书: 在线」，面板「运行状态」显示 `运行中 · pid <pid>`，日志尾部出现 `bridge starting` / `consumer started pid=...`，补漏 `last_check` 持续刷新。
5. 验证链路：给机器人发一条飞书消息，确认收到 OnIt 表情、队列出现 JSON、自动化「飞书消息处理」运行并回帖到飞书（以及面板聊天记录/图片出现）。

## 回滚：插件 → launchd

1. 先让插件停掉自己的桥（任选其一）：在 **Settings → Plugins → 飞书桥** 关闭 `manageBridge`（保持启用但不再 spawn），或 `orca plugin disable local.feishu-bridge --json`（`deactivate` 会停止子进程组）。确认 `pgrep -fl feishu_bridge.py` 无输出。
2. 重新交给 launchd（如你的环境有 plist）：

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<launchd-label>.plist
   launchctl print gui/$(id -u)/<launchd-label> | head -20
   pgrep -fl feishu_bridge.py
   ```

3. 发一条飞书消息验证回复链路；之后可按需 `orca plugin dev unload <dir>` / `orca plugin uninstall local.feishu-bridge`。

## 已知限制

- **只替换常驻层**：`topics.json`/`chat-context.md`、Orca 自动化及其 prompt、主题路由均不由插件改写；面板只读展示。共享文件的写入由分拣器/主题会话通过 `<botHome>/scripts/feishu_store.py` 完成（与微信桥同一套文件锁）。`bridge/feishu_bridge.py` 是当前 live 脚本的通用化副本（移除了个人常量），后续 live 脚本若改进需同步回仓库。
- **自动检测的边界**：`botHome` 需要 `<HOME>/.orca/bots` 下唯一一个 `scripts/feishu_bridge.py`；多个 bot home 时会进入「未配置」并列出候选名，请在 Settings 填 `botHome`。`automationId` 依赖 `orca automations list --json` 中名为「飞书消息处理」的自动化。`ownerOpenId` 的 lark-cli 检测需要 `ownerChatId` 且最近 10 条消息里有 `sender_type=user` 的消息；检测结果缓存在插件 storage（按 `ownerChatId` 绑定）。
- **launchd 检测可选**：`launchdLabel` 为空时跳过 `launchctl print`；非 darwin 平台也视为无 launchd。`pgrep -f <scriptPath>` 按命令行子串匹配，可能误报（偏安全）。
- **审批**：`orca plugin install` / `dev load` 需要用户按 Orca 给出的指纹批准；代码、版本或权限变化会产生新指纹。仓库不含 `node_modules`，也不需要 `@types/node`。
- **异常崩溃残留**：正常禁用/退出会 SIGTERM→SIGKILL 整个进程组；若 Orca 进程被 `SIGKILL`/崩溃，detached 的 Python 子进程可能残留。再次启用插件会因 `pgrep` 检测到外部桥进程而拒绝启动（不会双开），手动 `kill <pid>` 即可。
- **状态栏「在线」判定**：仅表示插件子进程存活，或检测到 launchd/外部桥进程；不等于 `lark-cli` 长连接此刻一定健康（长连接会约每小时超时重连，由补漏线程兜底）。
- **聊天/图片**：依赖 `lark-cli`、`sips` 与网络；不可用时保留上次成功数据并显示安全错误。只拉最近 30 条、最多 6 张缩略图（单张 ≤480px、JPEG ≤512 KiB，写入插件根目录的 `chat-images` 目录并保留当前快照 + 最近 30 个文件），不搜索/翻页/发送；非 macOS 无 `sips` 时图片仅显示 `[图片：缩略图不可用]`。折叠状态保存在面板本次运行内存中，重载恢复默认。
- **设置修改入口**：面板只读设置；只能在 Orca Settings → Plugins → 飞书桥 修改（修改后 worker 重新解析设置并 reconcile；子进程环境相关设置变化会重启桥以生效；`ownerChatId`/`homeDir`/`pathEnv` 变化会清空并重新拉取聊天与图片缓存）。
- **个人助理边界**：个人监听依赖 `lark-cli --as user` 的 `im:message:readonly` 等权限；autoSend 只允许 `autoSend.allowedChats` 明确列出的 chat_id，白名单为空时永不自动发送；`sensitive=true`、`uncertain=true`、低置信、空 evidence、命中拒绝词或不确定措辞、重复、超每小时上限都会强制转草稿通知。群 @ 识别依赖消息 `mentions` 含 owner open_id（不算 @所有人）；首次启用监听从当前时间开始，不补历史消息。reaction 事件需要飞书开发者后台开启 `im.message.reaction.created_v1` 订阅（bot 身份）。

## 发布到 Orca 社区目录（尚未执行）

本仓库已准备好发布的最小条件（无个人常量、MIT `LICENSE`、通用 README/模板、`orca-plugin.json` 版本 0.6.4）。正式发布还需人工执行：

1. 在 GitHub 创建**公开**仓库并推送本仓库（不要把 `<botHome>`、`bridge-config.json`、`.orca/`、日志或个人配置提交进去；`.gitignore` 已忽略 `.orca/` 与 `__pycache__/`）。
2. 给 GitHub 仓库加上 `orca-plugin` topic，并打标签 `v0.6.4`（或 `v<version>`，与 `orca-plugin.json` 一致）。
3. 在仓库内运行 `orca plugin release-entry . --json`，验证并生成用于 `orca-catalog.json` 的 `releases` 条目（只读本地 Git，取的是已提交的 HEAD）。
4. 向 Orca 社区 catalog 提交该 release 条目并等待审核；发布后用户可通过 `orca plugin install <publisher>.feishu-bridge` 安装（pluginKey 由 publisher 决定，本地文件夹安装仍是 `local.feishu-bridge`）。
5. 发布说明里建议提醒：首次使用需准备 `lark-cli` 登录、Python 3、可选 `sips`、按 `templates/` 初始化 bot home 与自动化。
