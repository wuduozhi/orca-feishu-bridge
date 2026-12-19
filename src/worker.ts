import type { OrcaWorkerApi } from 'orca/worker'
import { readBotFiles, readFileSignature } from './files'
import type { BridgeExit, BridgeSnapshot, RestartResult } from './protocol'
import { normalizeSettings, scriptPathFor, type BridgeSettings } from './settings'
import { BridgeSupervisor, type RestartOutcome, type RuntimeStatus } from './supervisor'
import { createRealDeps } from './system'

const STATUS_BAR_ID = 'bridge-status'
const FILE_POLL_MS = 2000
const BROADCAST_DEBOUNCE_MS = 30

type BarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

interface PersistedStats {
  restarts: number
  lastExit: BridgeExit | null
}

interface WorkerContext {
  settings: BridgeSettings
  status: RuntimeStatus
  readonly supervisor: BridgeSupervisor
  readonly disposables: { dispose(): void }[]
  pollTimer: ReturnType<typeof setInterval> | null
  broadcastTimer: ReturnType<typeof setTimeout> | null
  lastSignature: string
  lastBarKey: string
  lastSavedStatsKey: string
  ready: boolean
  stopped: boolean
}

let active: WorkerContext | null = null

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function parseStats(raw: unknown): PersistedStats {
  const stats: PersistedStats = { restarts: 0, lastExit: null }
  if (!raw || typeof raw !== 'object') return stats
  const doc = raw as { restarts?: unknown; lastExit?: unknown }
  if (typeof doc.restarts === 'number' && Number.isFinite(doc.restarts) && doc.restarts >= 0) {
    stats.restarts = Math.floor(doc.restarts)
  }
  if (doc.lastExit && typeof doc.lastExit === 'object') {
    const exit = doc.lastExit as { code?: unknown; signal?: unknown; at?: unknown }
    if (typeof exit.at === 'number' && Number.isFinite(exit.at)) {
      stats.lastExit = {
        code: typeof exit.code === 'number' ? exit.code : null,
        signal: typeof exit.signal === 'string' ? exit.signal : null,
        at: exit.at
      }
    }
  }
  return stats
}

function statsKey(stats: PersistedStats): string {
  return JSON.stringify(stats)
}

function barView(
  settings: BridgeSettings,
  status: RuntimeStatus
): { key: string; text: string; tone: BarTone; tooltip: string } {
  const pid = status.pid
  const restarts = `重启 ${status.restarts} 次`
  const loaded = status.launchd.loaded
  const launchdIssue = status.launchd.error !== null
  const external = status.externalPid
  let text = '飞书: 离线'
  let tone: BarTone = 'neutral'
  let tooltip = '飞书桥'

  if (status.state === 'running') {
    text = '飞书: 在线'
    tone = 'success'
    tooltip = `飞书桥运行中${pid !== null ? ` (pid ${pid})` : ''} · ${restarts}`
  } else if (status.state === 'blocked') {
    text = '飞书: 冲突'
    tone = 'warning'
    if (status.blockedReason === 'launchd') {
      tooltip = loaded
        ? `launchd ${settings.launchdLabel} 正在运行；插件未启动自己的桥`
        : `无法确认 launchd 状态（${status.launchd.error ?? '未知错误'}）；插件未启动桥`
    } else {
      tooltip = `检测到其他桥进程${external !== null ? ` (pid ${external})` : ''}；插件未启动桥`
    }
  } else if (status.state === 'backoff') {
    text = '飞书: 重连中'
    tone = 'warning'
    tooltip = `飞书桥已退出，等待自动重启${status.lastError ? `：${status.lastError}` : ''} · ${restarts}`
  } else if (status.state === 'starting' || status.state === 'stopping') {
    text = '飞书: 离线'
    tone = 'accent'
    tooltip = status.state === 'starting' ? '飞书桥启动中' : '飞书桥停止中'
  } else if (status.state === 'error') {
    text = '飞书: 离线'
    tone = 'danger'
    tooltip = `飞书桥错误：${status.lastError ?? '未知错误'}`
  } else if (loaded) {
    text = '飞书: 在线'
    tone = 'success'
    tooltip = `由 launchd 托管 (${settings.launchdLabel})；插件未接管（manageBridge=false）`
  } else if (external !== null) {
    text = '飞书: 在线'
    tone = 'success'
    tooltip = `外部桥进程 pid ${external}；插件未接管（manageBridge=false）`
  } else if (launchdIssue) {
    text = '飞书: 离线'
    tone = 'warning'
    tooltip = `manageBridge=false，且无法确认 launchd 状态：${status.launchd.error}`
  } else {
    text = '飞书: 离线'
    tone = 'neutral'
    tooltip = '飞书桥未运行（manageBridge=false，且未检测到 launchd 服务）'
  }
  return { key: `${text}|${tone}|${tooltip}`, text, tone, tooltip }
}

function fmtTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function stateLabel(snap: BridgeSnapshot): string {
  const rt = snap.runtime
  if (rt.state === 'running') return `在线（插件托管，pid ${rt.pid ?? '?'}）`
  if (rt.state === 'blocked') {
    if (rt.blockedReason === 'launchd') {
      return snap.launchd.loaded
        ? `未启动（launchd ${snap.launchd.label} 正在运行）`
        : `未启动（无法确认 launchd 状态：${snap.launchd.error ?? '未知错误'}）`
    }
    return `未启动（检测到其他桥进程${snap.externalPid !== null ? ` pid ${snap.externalPid}` : ''}）`
  }
  if (rt.state === 'backoff') return `重连中（上次退出 ${rt.lastExit ? `code=${rt.lastExit.code ?? 'null'} signal=${rt.lastExit.signal ?? 'null'}` : '未知'}）`
  if (rt.state === 'starting') return '启动中'
  if (rt.state === 'stopping') return '停止中'
  if (rt.state === 'error') return `错误（${rt.lastError ?? '未知'}）`
  if (snap.launchd.loaded) return `在线（由 launchd 托管，manageBridge=false）`
  if (snap.externalPid !== null) return `在线（外部桥进程 pid ${snap.externalPid}）`
  return '离线（manageBridge=false，且未检测到 launchd 服务）'
}

export function formatStatusText(snap: BridgeSnapshot): string {
  const lines: string[] = []
  lines.push(`飞书桥：${stateLabel(snap)}`)
  lines.push(`PID: ${snap.runtime.pid ?? '—'} · 重启: ${snap.runtime.restarts} 次 · 管理开关: ${snap.settings.manageBridge ? '开启' : '关闭'}`)
  lines.push(`launchd ${snap.launchd.label}: ${snap.launchd.loaded ? '已加载' : snap.launchd.error ? `检测失败 (${snap.launchd.error})` : '未加载'}`)
  lines.push(`botHome: ${snap.settings.botHome}`)
  lines.push(`脚本: ${snap.settings.scriptPath}`)
  if (snap.runtime.lastExit) {
    lines.push(`上次退出: code=${snap.runtime.lastExit.code ?? 'null'} signal=${snap.runtime.lastExit.signal ?? 'null'} @ ${fmtTime(snap.runtime.lastExit.at)}`)
  }
  if (snap.runtime.nextRestartAt !== null) {
    lines.push(`下次自动重启: ${fmtTime(snap.runtime.nextRestartAt)}`)
  }
  if (snap.runtime.lastError) lines.push(`最近错误: ${snap.runtime.lastError}`)
  lines.push(
    `日志: ${snap.log.exists ? `${snap.log.size} bytes，更新于 ${fmtTime(snap.log.mtimeMs)}` : '不存在'}${snap.log.error ? `（${snap.log.error}）` : ''}`
  )
  if (snap.sweep.expectedSeconds <= 0) {
    lines.push('补漏: 已禁用 (FEISHU_SWEEP_SECONDS=0)')
  } else if (snap.sweep.exists && snap.sweep.lastCheckMs !== null) {
    lines.push(
      `补漏: last_check ${fmtTime(snap.sweep.lastCheckMs)}（${Math.round(snap.sweep.ageSeconds ?? 0)} 秒前）${snap.sweep.stale ? ' [已过期]' : ''}`
    )
  } else {
    lines.push(`补漏: ${snap.sweep.error ? `读取失败（${snap.sweep.error}）` : '状态文件不存在'}`)
  }
  lines.push(
    `主题: ${snap.topics.total} 个（活跃 ${snap.topics.active} / 归档 ${snap.topics.archived}）${snap.topics.error ? ` 读取错误：${snap.topics.error}` : ''}`
  )
  return lines.join('\n')
}

/** Reads settings, runtime, files and builds the snapshot the panel and status command use. */
export async function buildSnapshot(
  settings: BridgeSettings,
  status: RuntimeStatus,
  now: number = Date.now()
): Promise<BridgeSnapshot> {
  const files = await readBotFiles(settings, now)
  return {
    now,
    settings: {
      botHome: settings.botHome,
      manageBridge: settings.manageBridge,
      launchdLabel: settings.launchdLabel,
      automationId: settings.automationId,
      ownerChatId: settings.ownerChatId,
      debounceSeconds: settings.debounceSeconds,
      sweepSeconds: settings.sweepSeconds,
      orcaCliCommand: settings.orcaCliCommand,
      homeDir: settings.homeDir,
      pathEnv: settings.pathEnv,
      scriptPath: scriptPathFor(settings.botHome)
    },
    runtime: {
      state: status.state,
      pid: status.pid,
      restarts: status.restarts,
      startedAt: status.startedAt,
      lastExit: status.lastExit,
      nextRestartAt: status.nextRestartAt,
      lastError: status.lastError,
      blockedReason: status.blockedReason
    },
    launchd: {
      label: status.launchd.label,
      loaded: status.launchd.loaded,
      checkedAt: status.launchd.checkedAt,
      error: status.launchd.error
    },
    externalPid: status.externalPid,
    log: files.log,
    sweep: files.sweep,
    topics: files.topics
  }
}

function scheduleBroadcast(orca: OrcaWorkerApi, ctx: WorkerContext): void {
  if (ctx.stopped || ctx.broadcastTimer !== null) return
  ctx.broadcastTimer = setTimeout(() => {
    ctx.broadcastTimer = null
    if (ctx.stopped) return
    void buildSnapshot(ctx.settings, ctx.supervisor.status())
      .then((snapshot) => {
        if (!ctx.stopped) orca.panels.post('bridge.changed', snapshot)
      })
      .catch((err) => orca.log(`broadcast snapshot failed: ${errorMessage(err)}`))
  }, BROADCAST_DEBOUNCE_MS)
}

async function updateStatusBar(orca: OrcaWorkerApi, ctx: WorkerContext): Promise<void> {
  const status = ctx.supervisor.status()
  ctx.status = status
  const view = barView(ctx.settings, status)
  if (view.key === ctx.lastBarKey) return
  ctx.lastBarKey = view.key
  try {
    await orca.host.call('statusBar.update', {
      id: STATUS_BAR_ID,
      text: view.text,
      tone: view.tone,
      tooltip: view.tooltip,
      visible: true
    })
  } catch (err) {
    ctx.lastBarKey = ''
    orca.log(`statusBar.update failed: ${errorMessage(err)}`)
  }
}

function persistStats(orca: OrcaWorkerApi, ctx: WorkerContext): void {
  const status = ctx.supervisor.status()
  const stats: PersistedStats = { restarts: status.restarts, lastExit: status.lastExit }
  const key = statsKey(stats)
  if (key === ctx.lastSavedStatsKey) return
  ctx.lastSavedStatsKey = key
  const value = {
    restarts: stats.restarts,
    lastExit: stats.lastExit
      ? { code: stats.lastExit.code, signal: stats.lastExit.signal, at: stats.lastExit.at }
      : null
  }
  void orca.storage.set('stats', value).catch((err) => {
    ctx.lastSavedStatsKey = ''
    orca.log(`persist stats failed: ${errorMessage(err)}`)
  })
}

async function handleSettingsChange(orca: OrcaWorkerApi, ctx: WorkerContext): Promise<void> {
  if (ctx.stopped || !ctx.ready) return
  try {
    const next = normalizeSettings(await orca.settings.get())
    if (JSON.stringify(next) === JSON.stringify(ctx.settings)) return
    orca.log('settings changed; reconciling bridge supervisor')
    ctx.settings = next
    await ctx.supervisor.setConfig(next)
    ctx.status = ctx.supervisor.status()
    await updateStatusBar(orca, ctx)
    ctx.lastSignature = await readFileSignature(next).catch(() => '')
    scheduleBroadcast(orca, ctx)
  } catch (err) {
    orca.log(`settings reload failed: ${errorMessage(err)}`)
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const settings = normalizeSettings(await orca.settings.get())

  let stats: PersistedStats = { restarts: 0, lastExit: null }
  try {
    stats = parseStats(await orca.storage.get('stats'))
  } catch (err) {
    orca.log(`read stats failed: ${errorMessage(err)}`)
  }

  let ctx: WorkerContext | null = null
  const supervisor = new BridgeSupervisor({
    settings,
    deps: createRealDeps(),
    initialRestarts: stats.restarts,
    initialLastExit: stats.lastExit,
    log: (message) => orca.log(`[supervisor] ${message}`),
    onStatus: (status) => {
      if (!ctx || ctx.stopped) return
      ctx.status = status
      persistStats(orca, ctx)
      void updateStatusBar(orca, ctx)
      scheduleBroadcast(orca, ctx)
    }
  })

  ctx = {
    settings,
    status: supervisor.status(),
    supervisor,
    disposables: [],
    pollTimer: null,
    broadcastTimer: null,
    lastSignature: '',
    lastBarKey: '',
    lastSavedStatsKey: statsKey(stats),
    ready: false,
    stopped: false
  }
  active = ctx
  const current = ctx

  current.disposables.push(
    orca.panels.handle('bridge.status', async () => buildSnapshot(current.settings, current.supervisor.status())),
    orca.panels.handle('bridge.restart', async (): Promise<RestartResult> => {
      const outcome: RestartOutcome = await current.supervisor.restart()
      current.status = current.supervisor.status()
      await updateStatusBar(orca, current)
      const snapshot = await buildSnapshot(current.settings, current.supervisor.status())
      return { ...outcome, snapshot }
    }),
    orca.commands.register('feishu-bridge.show-status', async () => {
      const snapshot = await buildSnapshot(current.settings, current.supervisor.status())
      return formatStatusText(snapshot)
    }),
    orca.commands.register('feishu-bridge.restart', async () => {
      const outcome = await current.supervisor.restart()
      current.status = current.supervisor.status()
      await updateStatusBar(orca, current)
      scheduleBroadcast(orca, current)
      return outcome.message
    }),
    orca.settings.onDidChange(() => {
      void handleSettingsChange(orca, current)
    })
  )

  await supervisor.start()
  if (current.stopped) return
  current.ready = true
  current.status = supervisor.status()
  await updateStatusBar(orca, current)
  persistStats(orca, current)
  current.lastSignature = await readFileSignature(current.settings).catch(() => '')
  scheduleBroadcast(orca, current)

  current.pollTimer = setInterval(() => {
    if (current.stopped) return
    void readFileSignature(current.settings)
      .then((signature) => {
        if (current.stopped || signature === current.lastSignature) return
        current.lastSignature = signature
        scheduleBroadcast(orca, current)
      })
      .catch(() => {})
  }, FILE_POLL_MS)
  const timer = current.pollTimer as unknown as { unref?: () => void }
  if (typeof timer.unref === 'function') timer.unref()

  orca.log(
    `feishu-bridge plugin ready (botHome=${current.settings.botHome}, manageBridge=${current.settings.manageBridge})`
  )
}

export async function deactivate(): Promise<void> {
  const ctx = active
  if (!ctx) return
  active = null
  ctx.stopped = true
  if (ctx.pollTimer !== null) {
    clearInterval(ctx.pollTimer)
    ctx.pollTimer = null
  }
  if (ctx.broadcastTimer !== null) {
    clearTimeout(ctx.broadcastTimer)
    ctx.broadcastTimer = null
  }
  for (const disposable of ctx.disposables) {
    try {
      disposable.dispose()
    } catch {
      // ignore
    }
  }
  ctx.disposables.length = 0
  try {
    await ctx.supervisor.stop()
  } catch {
    // Best effort; Orca waits only a short while for deactivate.
  }
}
