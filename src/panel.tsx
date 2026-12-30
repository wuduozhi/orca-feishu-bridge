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
import type { BridgeChatMessage, BridgeChatView, BridgeDraftView, BridgeSettingSource, BridgeSnapshot } from './protocol'

type KeyValueItem = { label: string; value: string | number | boolean | null; tone?: Tone; code?: boolean }

const snapshot = atom<BridgeSnapshot | null>(null)
const requestError = atom<string | null>(null)
const action = atom<{ ok: boolean; message: string } | null>(null)
const busy = atom(false)
const chatBusy = atom(false)
const loading = atom(true)

type SectionKey = 'runtime' | 'log' | 'sweep' | 'topics' | 'chat' | 'consumers' | 'personal' | 'autoSend' | 'audit' | 'errors'
const DEFAULT_SECTIONS: Record<SectionKey, boolean> = {
  runtime: true,
  // The log tail is the long section the owner wants folded by default; summary stays in the header.
  log: false,
  sweep: false,
  topics: false,
  chat: true,
  consumers: false,
  personal: false,
  autoSend: false,
  audit: false,
  errors: false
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

function consumersSummary(snap: BridgeSnapshot): string {
  const consumers = snap.personal.consumers
  const online = consumers.filter((c) => c.online).length
  return `${online}/${consumers.length} 在线 · ${consumers.map((c) => `${c.name} ${c.online ? '在线' : '离线'}`).join(' · ')}`
}

function personalSummary(snap: BridgeSnapshot): string {
  const watch = snap.personal.watch
  return `${watch.enabled ? '监听开启' : '监听关闭'} · 上次扫描 ${watch.lastScanAt ?? '—'} · 待发 ${snap.personal.drafts.pendingCount} · 已自动发 ${watch.autoSent}`
}

function autoSendSummary(snap: BridgeSnapshot): string {
  const auto = snap.personal.autoSend
  return `${auto.enabled ? '开启' : '关闭'}${auto.dryRun ? ' · dryRun' : ''} · 最低 ${auto.minConfidence} · 白名单 ${auto.allowedChats.length} · 本小时 ${auto.sentLastHour}/${auto.maxPerHour}`
}

function auditSummary(snap: BridgeSnapshot): string {
  const audit = snap.personal.audit
  if (audit.error) return `读取失败：${audit.error}`
  if (!audit.exists) return '文件不存在'
  return `${fmtBytes(audit.size)} · 更新于 ${fmtClock(audit.mtimeMs)}`
}

function errorsSummary(snap: BridgeSnapshot): string {
  const errors = snap.personal.errors
  if (errors.error) return `读取失败：${errors.error}`
  if (!errors.exists) return '日志不存在'
  const count = errors.tail ? errors.tail.split('\n').length : 0
  return count > 0 ? `${count} 条错误` : '暂无错误'
}

function draftLine(draft: BridgeDraftView, showStatus: boolean): string {
  const status = showStatus ? ` · ${draft.status}` : ''
  const auto = draft.autoSent ? ' · autoSent' : draft.dryRun && draft.wouldAutoSend ? ' · dryRun(would)' : ''
  const ext = draft.external ? ' · external' : ''
  return `#${draft.id}${status}${ext} · ${draft.source || draft.chatName || draft.chatType} · ${draft.sender || '—'} · ${draft.confidence}${draft.sensitive ? ' · sensitive' : ''}${auto}`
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

  const watchItems: KeyValueItem[] = snap
    ? [
        {
          label: '监听',
          value: snap.personal.watch.enabled ? '开启' : '关闭（personalWatch.enabled=false）',
          tone: snap.personal.watch.enabled ? 'success' : undefined
        },
        { label: '游标 (watermark)', value: snap.personal.watch.watermark ?? '尚未初始化' },
        { label: '上次扫描', value: snap.personal.watch.lastScanMs !== null ? fmtTime(snap.personal.watch.lastScanMs) : '—' },
        { label: '扫描会话数', value: snap.personal.watch.scannedChats },
        { label: '新消息 / 跳过', value: `${snap.personal.watch.newMessages} / ${snap.personal.watch.skipped}${snap.personal.watch.wouldDrafts > 0 ? `（would_draft ${snap.personal.watch.wouldDrafts}）` : ''}` },
        { label: '新建草稿 / 自动发', value: `${snap.personal.watch.draftsCreated} / ${snap.personal.watch.autoSent}` },
        { label: '状态文件', value: snap.personal.watch.stateFile, code: true },
        {
          label: '心跳',
          value: snap.personal.state.heartbeatMs !== null
            ? `${fmtTime(snap.personal.state.heartbeatMs)}${snap.personal.state.stale ? '（已过期）' : ''}`
            : '—',
          tone: snap.personal.state.stale ? 'warning' : undefined
        },
        {
          label: '配置',
          value: `poll ${snap.settings.pollSeconds}s · p2p ${snap.settings.watchP2P ? '开' : '关'} · group ${snap.settings.watchGroups ? '开' : '关'} · maxChats ${snap.settings.maxChats} · qa ${snap.settings.orcaQaCommand}`
        },
        {
          label: '最近错误',
          value: snap.personal.watch.lastError ?? snap.personal.state.error ?? '无',
          tone: snap.personal.watch.lastError || snap.personal.state.error ? 'danger' : undefined
        },
        {
          label: '最近跳过',
          value: snap.personal.watch.lastSkip
            ? `${snap.personal.watch.lastSkip.ts} · ${snap.personal.watch.lastSkip.reason}` +
              (snap.personal.watch.lastSkip.wouldDraft ? ' · would_draft' : '') +
              ` · ${snap.personal.watch.lastSkip.sender}（${snap.personal.watch.lastSkip.senderId}）` +
              ` · ${snap.personal.watch.lastSkip.question.slice(0, 60)}` +
              (snap.personal.watch.lastSkip.detail ? ` · ${snap.personal.watch.lastSkip.detail}` : '')
            : '无',
          tone: snap.personal.watch.lastSkip ? 'warning' : undefined
        }
      ]
    : []

  const consumerItems: KeyValueItem[] = snap
    ? snap.personal.consumers.map((consumer) => ({
        label: consumer.name,
        value:
          `${consumer.online ? '在线' : '离线'} · ${consumer.eventKey}` +
          (consumer.pid !== null ? ` · pid ${consumer.pid}` : '') +
          (consumer.startedAt ? ` · 启动 ${consumer.startedAt}` : '') +
          (consumer.lastError ? ` · ${consumer.lastError}` : ''),
        tone: consumer.online ? 'success' : 'warning'
      }))
    : []

  const autoSendItems: KeyValueItem[] = snap
    ? [
        {
          label: 'autoSend',
          value: `${snap.personal.autoSend.enabled ? '开启' : '关闭'}${snap.personal.autoSend.dryRun ? '（dryRun 观察模式）' : ''}`,
          tone: snap.personal.autoSend.enabled ? 'success' : undefined
        },
        { label: '最低置信度', value: snap.personal.autoSend.minConfidence },
        {
          label: '白名单 allowedChats',
          value: snap.personal.autoSend.allowedChats.length > 0
            ? `${snap.personal.autoSend.allowedChats.length} 个：${snap.personal.autoSend.allowedChats.join('、')}`
            : '空（不允许自动发送）',
          tone: snap.personal.autoSend.allowedChats.length > 0 ? undefined : 'warning'
        },
        {
          label: 'denyKeywords',
          value: snap.personal.autoSend.denyKeywords.length > 0
            ? snap.personal.autoSend.denyKeywords.join('、')
            : '（无）'
        },
        {
          label: '每小时额度',
          value: `本小时已自动发 ${snap.personal.autoSend.sentLastHour} / ${snap.personal.autoSend.maxPerHour}，剩余 ${snap.personal.autoSend.remaining}`
        },
        {
          label: '确认 reaction',
          value: snap.settings.reactionEmojis
        }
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
              title="事件消费者（receive / reaction）"
              description={consumersSummary(snap)}
              open={open.consumers}
              onChange={(next) => setSection('consumers', next)}
            >
              <Stack gap="xs">
                <KeyValue items={consumerItems} />
                <Text muted size="xs">
                  消费者由桥进程托管；reaction 用于草稿通知上的秒级确认。
                </Text>
              </Stack>
            </Collapsible>
          </Card>

          <Card>
            <Collapsible
              title="个人监听与草稿"
              description={personalSummary(snap)}
              open={open.personal}
              onChange={(next) => setSection('personal', next)}
            >
              <Stack gap="sm">
                <KeyValue items={watchItems} />
                <Text muted size="xs">
                  待发草稿 · {snap.personal.drafts.path}
                </Text>
                {snap.personal.drafts.error ? (
                  <Text tone="danger" size="xs">
                    读取草稿失败：{snap.personal.drafts.error}
                  </Text>
                ) : snap.personal.drafts.pending.length === 0 ? (
                  <Text muted size="xs">
                    没有待发草稿
                  </Text>
                ) : (
                  <List label="待发草稿">
                    {snap.personal.drafts.pending.map((draft) => (
                      <ListItem
                        key={`pending-${draft.id}`}
                        title={draftLine(draft, false)}
                        description={`${draft.question.slice(0, 80)}${draft.question.length > 80 ? '…' : ''}`}
                      />
                    ))}
                  </List>
                )}
                {snap.personal.drafts.recent.length > 0 ? (
                  <List label="最近草稿 / 发送记录">
                    {snap.personal.drafts.recent.map((draft) => (
                      <ListItem
                        key={`recent-${draft.id}`}
                        title={draftLine(draft, true)}
                        description={
                          `→ ${draft.sender}${draft.sentAt ? ` · 发送于 ${draft.sentAt}` : ''}` +
                          (draft.decisionReasons.length > 0 ? ` · 未自动发：${draft.decisionReasons.join('；')}` : '')
                        }
                      />
                    ))}
                  </List>
                ) : null}
              </Stack>
            </Collapsible>
          </Card>

          <Card>
            <Collapsible
              title="autoSend 与白名单"
              description={autoSendSummary(snap)}
              open={open.autoSend}
              onChange={(next) => setSection('autoSend', next)}
            >
              <Stack gap="xs">
                <KeyValue items={autoSendItems} />
                <Text muted size="xs">
                  autoSend 规则由桥内判定：需 confidence ≥ 最低置信、uncertain/sensitive=false、evidence 非空、来源在白名单、未命中拒绝词、无不确定措辞、未重复且未超每小时上限；dryRun 只记录不发送。
                </Text>
              </Stack>
            </Collapsible>
          </Card>

          <Card>
            <Collapsible
              title="发送审计 (qa/audit.jsonl)"
              description={auditSummary(snap)}
              open={open.audit}
              onChange={(next) => setSection('audit', next)}
            >
              <Stack gap="xs">
                <Text muted size="xs">
                  {snap.personal.audit.path}
                </Text>
                {snap.personal.audit.error ? (
                  <Text tone="danger" size="xs">
                    读取审计失败：{snap.personal.audit.error}
                  </Text>
                ) : (
                  <CodeView
                    code={snap.personal.audit.tail || '（暂无审计记录）'}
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
              title="错误日志尾部"
              description={errorsSummary(snap)}
              open={open.errors}
              onChange={(next) => setSection('errors', next)}
            >
              <Stack gap="xs">
                <Text muted size="xs">
                  {snap.personal.errors.path}
                </Text>
                {snap.personal.errors.error ? (
                  <Text tone="danger" size="xs">
                    读取错误日志失败：{snap.personal.errors.error}
                  </Text>
                ) : (
                  <CodeView
                    code={snap.personal.errors.tail || '（暂无错误）'}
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
