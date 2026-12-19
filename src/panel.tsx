// Components panel for the Feishu bridge plugin. No build step: Orca transpiles this TSX when
// the panel loads. State lives in atoms; files are read by the worker, never here.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  Heading,
  Image,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  set,
  Skeleton,
  Stack,
  Text,
  update,
  type PanelContext,
  type Tone
} from 'orca'
import type { BridgeChatMessage, BridgeChatView, BridgeSettingSource, BridgeSnapshot } from './protocol'

type KeyValueItem = { label: string; value: string | number | boolean | null; tone?: Tone; code?: boolean }

const snapshot = atom<BridgeSnapshot | null>(null)
const requestError = atom<string | null>(null)
const action = atom<{ ok: boolean; message: string } | null>(null)
const busy = atom(false)
const chatBusy = atom(false)
const loading = atom(true)

type SectionKey = 'runtime' | 'log' | 'sweep' | 'topics' | 'chat'
const DEFAULT_SECTIONS: Record<SectionKey, boolean> = {
  runtime: true,
  // The log tail is the long section the owner wants folded by default; summary stays in the header.
  log: false,
  sweep: false,
  topics: false,
  chat: true
}
const sectionsOpen = atom<Record<SectionKey, boolean>>({ ...DEFAULT_SECTIONS })

function setSection(key: SectionKey, open: boolean): void {
  update(sectionsOpen, (previous) => (previous[key] === open ? previous : { ...previous, [key]: open }))
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function applySnapshot(next: BridgeSnapshot): void {
  const current = read(snapshot)
  if (current && next.now < current.now) return
  set(snapshot, next)
}

function fmtTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtClock(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`
}

function runtimeSummary(snap: BridgeSnapshot, view: StatusView | null): string {
  const pid = snap.runtime.pid !== null ? ` · pid ${snap.runtime.pid}` : ''
  return `${view ? view.badge : '—'}${pid} · 重启 ${snap.runtime.restarts} 次`
}

function logSummary(snap: BridgeSnapshot): string {
  if (snap.log.error) return `读取失败：${snap.log.error}`
  if (!snap.log.exists) return '文件不存在'
  return `${fmtBytes(snap.log.size)} · 更新于 ${fmtClock(snap.log.mtimeMs)}`
}

function sweepSummary(snap: BridgeSnapshot): string {
  const sweep = snap.sweep
  if (sweep.expectedSeconds <= 0) return '已禁用 (FEISHU_SWEEP_SECONDS=0)'
  if (sweep.error) return `读取失败：${sweep.error}`
  if (!sweep.exists || sweep.lastCheckMs === null) return '状态文件不存在'
  const age = sweep.ageSeconds !== null ? `${Math.round(sweep.ageSeconds)} 秒前` : '—'
  return `${sweep.stale ? '已过期' : '正常'} · last_check ${age}`
}

function topicsSummary(snap: BridgeSnapshot): string {
  return `共 ${snap.topics.total} 个 · 活跃 ${snap.topics.active} · 归档 ${snap.topics.archived}`
}

function chatSummary(chat: BridgeChatView): string {
  if (chat.fetchedAt === null) {
    return chat.error ? `读取失败：${chat.error}` : '尚未刷新'
  }
  const failed = chat.error ? ' · 刷新失败' : ''
  return `${chat.messages.length} 条 · 更新于 ${fmtClock(chat.fetchedAt)}${failed}`
}

function sourceLabel(source: BridgeSettingSource): string {
  switch (source) {
    case 'setting':
      return '手动设置'
    case 'detected':
      return '自动检测'
    case 'topics':
      return 'topics.json'
    case 'bridge-config':
      return 'bridge-config.json'
    case 'cache':
      return '缓存'
    case 'lark-cli':
      return 'lark-cli 检测'
    case 'environment':
      return '环境变量'
    case 'ambiguous':
      return '多个候选'
    case 'missing':
    default:
      return '未解析'
  }
}

function withSource(value: string, source: BridgeSettingSource): string {
  return value ? `${value} · ${sourceLabel(source)}` : '未解析'
}

function senderLabel(sender: string): string {
  if (sender === 'owner') return '主人'
  if (sender === 'bot') return '机器人'
  return sender || '未知'
}

function ChatRow({ message }: { message: BridgeChatMessage }) {
  const fromOwner = message.sender === 'owner'
  const fromBot = message.sender === 'bot'
  return (
    <Row justify={fromOwner ? 'end' : 'start'}>
      <Box
        direction="column"
        gap="xs"
        padding="sm"
        radius="md"
        maxWidth="85%"
        background={fromBot ? 'accent' : 'muted'}
        border={fromBot ? 'accent' : undefined}
      >
        <Row gap="xs" justify="between" align="center">
          <Text size="xs" weight="semibold" tone={fromBot ? 'accent' : undefined}>
            {senderLabel(message.sender)}
            {message.isReply ? ' · 回复' : ''}
          </Text>
          <Text size="xs" muted>
            {message.time || '—'}
          </Text>
        </Row>
        {message.text ? (
          <Text size="sm">{message.text}</Text>
        ) : message.images.length === 0 ? (
          <Text size="sm">（空消息）</Text>
        ) : null}
        {message.images.map((image) =>
          image.src ? (
            // Image loads plugin-relative files through Orca (data: URIs are rejected).
            <Image
              key={`${image.messageId}:${image.fileKey}`}
              src={image.src}
              alt="图片"
              size="md"
              fit="contain"
              rounded
            />
          ) : (
            <Text key={`${image.messageId}:${image.fileKey}`} muted size="xs">
              {image.note ? `[图片：${image.note}]` : '[图片]'}
            </Text>
          )
        )}
      </Box>
    </Row>
  )
}

interface StatusView {
  badge: string
  tone: Tone
  detail: string
  guidance: string | null
}

function describe(snap: BridgeSnapshot): StatusView {
  const rt = snap.runtime
  if (rt.state === 'running') {
    return {
      badge: '在线',
      tone: 'success',
      detail: `运行中${rt.pid !== null ? ` · pid ${rt.pid}` : ''}`,
      guidance: null
    }
  }
  if (rt.state === 'blocked') {
    if (rt.blockedReason === 'config') {
      return {
        badge: '未配置',
        tone: 'warning',
        detail: snap.settings.resolution.botHomeError ?? '未设置 botHome',
        guidance:
          '请在 Orca Settings → Plugins → 飞书桥 填写 botHome（包含 scripts/feishu_bridge.py 的机器人目录），' +
          '或确保 ~/.orca/bots 下只有一个带 feishu_bridge.py 的机器人目录后刷新。'
      }
    }
    if (rt.blockedReason === 'launchd') {
      if (snap.launchd.loaded) {
        return {
          badge: '未启动',
          tone: 'warning',
          detail: `launchd 服务 ${snap.launchd.label} 仍在加载`,
          guidance:
            `为避免两条长连接，插件不会启动自己的桥。默认 manageBridge=true：先停掉 launchd（launchctl bootout gui/$(id -u)/${snap.launchd.label}），` +
            '确认没有 feishu_bridge.py 进程后，插件会在约 2 秒内自动开始守护（切换步骤见 README.md）。'
        }
      }
      return {
        badge: '未启动',
        tone: 'warning',
        detail: `无法确认 launchd 状态（${snap.launchd.error ?? '未知错误'}）`,
        guidance: '为避免双长连接，未启动桥。检查 launchctl 是否可用后会自动重试。'
      }
    }
    return {
      badge: '未启动',
      tone: 'warning',
      detail: `检测到其他桥进程${snap.externalPid !== null ? ` (pid ${snap.externalPid})` : ''}`,
      guidance: '为避免双长连接，插件不会启动自己的桥。确认并停止该进程后会自动重试。'
    }
  }
  if (rt.state === 'backoff') {
    const exit = rt.lastExit
    const reason = exit
      ? `上次退出 code=${exit.code ?? 'null'} signal=${exit.signal ?? 'null'} @ ${fmtTime(exit.at)}`
      : '桥已退出'
    const next = rt.nextRestartAt !== null ? `，下次重试 ${fmtTime(rt.nextRestartAt)}` : ''
    return {
      badge: '重连中',
      tone: 'warning',
      detail: `${reason}${next}`,
      guidance: rt.lastError ? `最近错误：${rt.lastError}` : null
    }
  }
  if (rt.state === 'starting') {
    return { badge: '启动中', tone: 'accent', detail: '正在启动桥进程', guidance: null }
  }
  if (rt.state === 'stopping') {
    return { badge: '停止中', tone: 'neutral', detail: '正在停止桥进程', guidance: null }
  }
  if (rt.state === 'error') {
    return { badge: '错误', tone: 'danger', detail: rt.lastError ?? '未知错误', guidance: null }
  }
  // disabled (manageBridge=false, explicit opt-out): show whether something else keeps the bridge online.
  if (snap.launchd.loaded) {
    return {
      badge: '在线 (launchd)',
      tone: 'success',
      detail: `当前由 launchd 托管 (${snap.launchd.label})，插件只观察不启动`,
      guidance: '当前 manageBridge=false（手动关闭），插件只观察不启动。打开 manageBridge 后，停掉 launchd 时插件会自动接管；步骤见 README.md。'
    }
  }
  if (snap.externalPid !== null) {
    return {
      badge: '在线 (外部)',
      tone: 'success',
      detail: `外部桥进程 pid ${snap.externalPid}`,
      guidance: '插件未接管（manageBridge=false）。'
    }
  }
  if (snap.launchd.error !== null) {
    return {
      badge: '离线',
      tone: 'warning',
      detail: `manageBridge=false，且无法确认 launchd 状态：${snap.launchd.error}`,
      guidance: null
    }
  }
  return {
    badge: '离线',
    tone: 'neutral',
    detail: '未运行（manageBridge=false，且未检测到 launchd 服务）',
    guidance: null
  }
}

function canRestart(snap: BridgeSnapshot): boolean {
  return (
    snap.settings.manageBridge &&
    snap.runtime.state !== 'blocked' &&
    snap.runtime.state !== 'stopping' &&
    !snap.launchd.loaded &&
    snap.launchd.error === null &&
    snap.externalPid === null
  )
}

async function refresh(): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request('bridge.status')
    applySnapshot(next)
    set(requestError, null)
  } catch (err) {
    set(requestError, `读取状态失败：${errorMessage(err)}`)
  } finally {
    set(loading, false)
  }
}

async function refreshChat(): Promise<void> {
  set(chatBusy, true)
  try {
    const next = await plugin.request('bridge.status', { refreshChat: true })
    applySnapshot(next)
    set(requestError, null)
  } catch (err) {
    set(requestError, `刷新聊天记录失败：${errorMessage(err)}`)
  } finally {
    set(chatBusy, false)
  }
}

async function restartBridge(): Promise<void> {
  set(busy, true)
  set(action, null)
  try {
    const result = await plugin.request('bridge.restart')
    applySnapshot(result.snapshot)
    set(action, { ok: result.ok, message: result.message })
  } catch (err) {
    set(action, { ok: false, message: `重启失败：${errorMessage(err)}` })
  } finally {
    set(busy, false)
  }
}

/** Runs once before the first render; subscriptions end with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bridge.changed', (next) => {
      applySnapshot(next)
      set(requestError, null)
      set(loading, false)
    })
  )
  void refresh()
}

export default function Panel() {
  const snap = read(snapshot)
  const error = read(requestError)
  const result = read(action)
  const isBusy = read(busy)
  const isChatBusy = read(chatBusy)
  const isLoading = read(loading)
  const open = read(sectionsOpen)

  const view = snap ? describe(snap) : null
  const restartable = snap ? canRestart(snap) : false

  const statusItems: KeyValueItem[] = snap
    ? [
        { label: '状态', value: view ? view.detail : '—', tone: view?.tone },
        { label: 'PID', value: snap.runtime.pid !== null ? String(snap.runtime.pid) : '—', code: snap.runtime.pid !== null },
        { label: '重启次数', value: snap.runtime.restarts },
        {
          label: '上次退出',
          value: snap.runtime.lastExit
            ? `code ${snap.runtime.lastExit.code ?? 'null'} / signal ${snap.runtime.lastExit.signal ?? 'null'} · ${fmtTime(snap.runtime.lastExit.at)}`
            : '—'
        },
        {
          label: '下次自动重启',
          value: snap.runtime.nextRestartAt !== null ? fmtTime(snap.runtime.nextRestartAt) : '—'
        },
        {
          label: 'launchd',
          value: `${snap.launchd.label}: ${snap.launchd.loaded ? '已加载' : snap.launchd.error !== null ? `检测失败（${snap.launchd.error}）` : '未加载'}`,
          tone: snap.launchd.loaded ? 'warning' : snap.launchd.error !== null ? 'danger' : undefined
        },
        {
          label: '外部桥进程',
          value: snap.externalPid !== null ? `pid ${snap.externalPid}` : '无',
          tone: snap.externalPid !== null ? 'warning' : undefined
        },
        { label: '管理开关', value: snap.settings.manageBridge ? '开启 (manageBridge=true)' : '关闭 (manageBridge=false)' },
        {
          label: 'botHome',
          value: snap.settings.botHome
            ? withSource(snap.settings.botHome, snap.settings.resolution.botHome)
            : '未配置 · 请在 Settings 填写',
          code: Boolean(snap.settings.botHome)
        },
        { label: '脚本', value: snap.settings.scriptPath || '—', code: Boolean(snap.settings.scriptPath) },
        {
          label: 'ownerChatId',
          value: withSource(snap.settings.ownerChatId, snap.settings.resolution.ownerChatId),
          code: Boolean(snap.settings.ownerChatId)
        },
        {
          label: 'ownerOpenId',
          value: snap.settings.ownerOpenId
            ? withSource(snap.settings.ownerOpenId, snap.settings.resolution.ownerOpenId)
            : `未解析${snap.settings.resolution.ownerOpenIdError ? `：${snap.settings.resolution.ownerOpenIdError}` : ''}`
        },
        {
          label: '自动化 ID',
          value: snap.settings.automationId
            ? withSource(snap.settings.automationId, snap.settings.resolution.automationId)
            : `未解析${snap.settings.resolution.automationIdError ? `：${snap.settings.resolution.automationIdError}` : ''}`
        },
        { label: 'HOME', value: withSource(snap.settings.homeDir, snap.settings.resolution.homeDir), code: true },
        { label: 'PATH', value: withSource(snap.settings.pathEnv, snap.settings.resolution.pathEnv), code: true }
      ]
    : []

  const sweepItems: KeyValueItem[] = snap
    ? [
        {
          label: '状态',
          value:
            snap.sweep.expectedSeconds <= 0
              ? '已禁用 (FEISHU_SWEEP_SECONDS=0)'
              : snap.sweep.stale
                ? '已过期（未按时更新）'
                : snap.sweep.exists && snap.sweep.lastCheckMs !== null
                  ? '正常'
                  : snap.sweep.error
                    ? `读取失败：${snap.sweep.error}`
                    : '状态文件不存在',
          tone:
            snap.sweep.expectedSeconds <= 0
              ? undefined
              : snap.sweep.stale
                ? 'warning'
                : snap.sweep.exists && snap.sweep.lastCheckMs !== null
                  ? 'success'
                  : 'neutral'
        },
        { label: 'last_check', value: fmtTime(snap.sweep.lastCheckMs) },
        {
          label: '距今',
          value: snap.sweep.ageSeconds !== null ? `${Math.round(snap.sweep.ageSeconds)} 秒` : '—'
        },
        { label: '期望间隔', value: `${snap.sweep.expectedSeconds} 秒` },
        { label: '状态文件', value: snap.sweep.path, code: true }
      ]
    : []

  const topicItems: KeyValueItem[] = snap
    ? [
        { label: '总计', value: snap.topics.total },
        { label: '活跃', value: snap.topics.active, tone: snap.topics.active > 0 ? 'success' : undefined },
        { label: '归档', value: snap.topics.archived },
        { label: 'updated_at', value: snap.topics.updatedAt ?? '—' }
      ]
    : []

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>飞书桥</Heading>
        {view ? <Badge tone={view.tone}>{view.badge}</Badge> : <Badge tone="neutral">加载中</Badge>}
      </Row>
      <Text muted size="xs">
        监管本地 feishu_bridge.py：不改脚本、不写 bot home、不操作 launchd 服务。长连接、队列、主题路由保持原样。
      </Text>

      {error ? (
        <Callout tone="danger" title="读取状态失败">
          {error}
        </Callout>
      ) : null}

      {snap && view?.guidance ? (
        <Callout tone={view.tone === 'success' ? 'neutral' : 'warning'} title={view.badge === '在线 (launchd)' ? '当前由 launchd 托管' : undefined}>
          {view.guidance}
        </Callout>
      ) : null}

      {snap && snap.runtime.state === 'disabled' && !snap.launchd.loaded && snap.externalPid === null && snap.launchd.error === null ? (
        <Callout tone="neutral" title="桥未运行">
          manageBridge 已关闭（手动关闭）且未检测到 launchd 服务。打开 manageBridge 后插件会启动并守护桥。
        </Callout>
      ) : null}

      <Row gap="xs" wrap>
        <Button
          icon="refresh"
          tone="accent"
          onPress={restartBridge}
          disabled={!snap || !restartable || isBusy}
          tooltip={
            snap && !restartable
              ? snap.settings.manageBridge
                ? '当前存在冲突，插件不会重启桥'
                : 'manageBridge 关闭时不会启动或重启桥'
              : undefined
          }
        >
          {isBusy ? '重启中…' : '重启桥'}
        </Button>
        <Button variant="ghost" icon="refresh" onPress={refresh} disabled={isBusy || isLoading}>
          刷新
        </Button>
      </Row>

      {result ? (
        <Callout tone={result.ok ? 'success' : 'danger'}>{result.message}</Callout>
      ) : null}

      {snap ? (
        <>
          <Card>
            <Collapsible
              title="运行状态"
              description={runtimeSummary(snap, view)}
              open={open.runtime}
              onChange={(next) => setSection('runtime', next)}
            >
              <KeyValue items={statusItems} />
            </Collapsible>
          </Card>

          <Card>
            <Collapsible
              title="桥日志尾部"
              description={logSummary(snap)}
              open={open.log}
              onChange={(next) => setSection('log', next)}
            >
              <Stack gap="xs">
                <Text muted size="xs">
                  {snap.log.path}
                  {snap.log.exists
                    ? ` · ${fmtBytes(snap.log.size)} · 更新于 ${fmtTime(snap.log.mtimeMs)}`
                    : '（文件不存在）'}
                </Text>
                {snap.log.error ? (
                  <Text tone="danger" size="xs">
                    读取日志失败：{snap.log.error}
                  </Text>
                ) : (
                  <CodeView
                    code={snap.log.tail || '（日志为空）'}
                    language="text"
                    lineNumbers={false}
                    wrap
                    maxHeight="md"
                  />
                )}
              </Stack>
            </Collapsible>
          </Card>

          <Card>
            <Collapsible
              title="补漏线程状态 (feishu-bridge-sweep.json)"
              description={sweepSummary(snap)}
              open={open.sweep}
              onChange={(next) => setSection('sweep', next)}
            >
              <Stack gap="xs">
                <KeyValue items={sweepItems} />
              </Stack>
            </Collapsible>
          </Card>

          <Card>
            <Collapsible
              title="主题 (feishu/topics.json)"
              description={topicsSummary(snap)}
              open={open.topics}
              onChange={(next) => setSection('topics', next)}
            >
              <Stack gap="sm">
                <KeyValue items={topicItems} />
                {snap.topics.error ? (
                  <Text tone="danger" size="xs">
                    读取主题失败：{snap.topics.error}
                  </Text>
                ) : snap.topics.recent.length > 0 ? (
                  <List label="最近活跃主题">
                    {snap.topics.recent.map((topic) => (
                      <ListItem
                        key={topic.slug || topic.name}
                        title={topic.name}
                        description={`${topic.slug} · ${topic.lastActive ?? '—'}`}
                      />
                    ))}
                  </List>
                ) : (
                  <Text muted size="xs">
                    暂无活跃主题
                  </Text>
                )}
                <Text muted size="xs">
                  {snap.topics.path}
                </Text>
              </Stack>
            </Collapsible>
          </Card>

          <Card>
            <Collapsible
              title="飞书聊天记录"
              description={chatSummary(snap.chat)}
              open={open.chat}
              onChange={(next) => setSection('chat', next)}
            >
              <Stack gap="sm">
                <Row justify="between" align="center" gap="xs" wrap>
                  <Text muted size="xs">
                    主人与机器人的私聊 · 只读
                    {snap.chat.fetchedAt !== null ? ` · 最近 ${snap.chat.messages.length} 条` : ''}
                  </Text>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="refresh"
                    onPress={refreshChat}
                    disabled={isChatBusy}
                    tooltip="通过本地 lark-cli 重新拉取最近消息"
                  >
                    {isChatBusy ? '刷新中…' : '刷新聊天'}
                  </Button>
                </Row>
                {snap.chat.error ? (
                  <Text tone="danger" size="xs">
                    刷新聊天失败：{snap.chat.error}
                    {snap.chat.messages.length > 0 ? '（显示上次成功的数据）' : ''}
                  </Text>
                ) : null}
                {snap.chat.messages.length === 0 ? (
                  <Text muted size="xs">
                    {snap.chat.fetchedAt === null && !snap.chat.error ? '正在读取聊天记录…' : '暂无聊天记录'}
                  </Text>
                ) : (
                  <Stack gap="xs">
                    {snap.chat.messages.map((message, index) => (
                      <ChatRow key={`${message.messageId || message.time}:${index}`} message={message} />
                    ))}
                  </Stack>
                )}
              </Stack>
            </Collapsible>
          </Card>
        </>
      ) : isLoading && !error ? (
        <Card title="运行状态">
          <Skeleton shape="block" lines={4} label="正在读取状态" />
        </Card>
      ) : null}

      <Text muted size="xs">
        设置项在 Orca Settings → Plugins → 飞书桥 中修改（manageBridge 默认开启；检测到 launchd 或另一个桥进程时会显示冲突且不启动）。切换步骤见 README.md。
      </Text>
    </Stack>
  )
}
