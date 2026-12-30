import { botFilePaths } from './files'
import { PYTHON_COMMAND, buildChildEnv, childArgs, scriptPathFor, type BridgeSettings } from './settings'
import type { BridgeExit, BridgeRuntimeState } from './protocol'

export interface ManagedChild {
  pid?: number
  on(event: string, listener: (...args: any[]) => void): unknown
  once(event: string, listener: (...args: any[]) => void): unknown
  kill(signal?: string): boolean
}

export interface SpawnChildOptions {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  detached: boolean
  outLog: string
  errLog: string
}

export interface LaunchdCheckResult {
  loaded: boolean
  error: string | null
}

export interface SupervisorDeps {
  spawnChild: (options: SpawnChildOptions) => ManagedChild
  checkLaunchd: (label: string) => Promise<LaunchdCheckResult>
  findBridgePids: (scriptPath: string) => Promise<number[]>
  /** Sends a signal to the child, ideally its whole process group. */
  signalChild: (child: ManagedChild, signal: 'SIGTERM' | 'SIGKILL') => void
  now?: () => number
  /** Delay before each automatic restart attempt; the last value repeats. */
  backoffMs?: number[]
  /** A child that stayed up this long resets the backoff sequence. */
  stableMs?: number
  /** How often the supervisor re-checks launchd and the child. */
  tickMs?: number
  /** How long to wait for SIGTERM before SIGKILL. */
  graceMs?: number
  killWaitMs?: number
}

export interface SupervisorOptions {
  settings: BridgeSettings
  deps: SupervisorDeps
  /** Installed plugin root; forwarded so the bridge can run the built-in bridge/orca_qa.py. */
  pluginRoot?: string
  initialRestarts?: number
  initialLastExit?: BridgeExit | null
  onStatus?: (status: RuntimeStatus) => void
  log?: (message: string) => void
}

export interface LaunchdStatus {
  label: string
  loaded: boolean
  checkedAt: number
  error: string | null
}

export interface RuntimeStatus {
  state: BridgeRuntimeState
  pid: number | null
  restarts: number
  startedAt: number | null
  lastExit: BridgeExit | null
  nextRestartAt: number | null
  lastError: string | null
  blockedReason: 'launchd' | 'other-process' | 'config' | null
  launchd: LaunchdStatus
  externalPid: number | null
}

export interface RestartOutcome {
  ok: boolean
  reason: 'disabled' | 'config' | 'launchd' | 'other-process' | 'spawn-failed' | null
  message: string
}

const DEFAULT_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
const DEFAULT_STABLE_MS = 30000
const DEFAULT_TICK_MS = 2000
const DEFAULT_GRACE_MS = 500
const DEFAULT_KILL_WAIT_MS = 150

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function waitWithTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    void promise.then(finish, finish)
  })
}

/**
 * Supervises the existing Python bridge (`feishu_bridge.py`) as a child process.
 *
 * Safety rules baked in:
 * - `manageBridge: false` (an explicit opt-out) never spawns anything; it only observes
 *   launchd / logs.
 * - `manageBridge` defaults to true: installing the plugin manages the bridge unless an
 *   explicit false turns it into an observer.
 * - Even when `manageBridge` is true, the supervisor refuses to spawn while the launchd
 *   service is loaded (or its state cannot be verified) or another bridge process exists,
 *   and it stops its own child if launchd gets loaded underneath it.
 * - It never runs launchctl bootstrap/bootout or touches the launchd service itself.
 */
export class BridgeSupervisor {
  private settings: BridgeSettings
  private readonly deps: SupervisorDeps
  private readonly pluginRoot: string
  private readonly now: () => number
  private readonly backoffMs: number[]
  private readonly stableMs: number
  private readonly tickMs: number
  private readonly graceMs: number
  private readonly killWaitMs: number
  private readonly onStatus?: (status: RuntimeStatus) => void
  private readonly log: (message: string) => void

  private child: ManagedChild | null = null
  private startedAt: number | null = null
  private restarts: number
  private spawnedOnce = false
  private lastExit: BridgeExit | null
  private nextRestartAt: number | null = null
  private lastError: string | null = null
  private blockedReason: 'launchd' | 'other-process' | 'config' | null = null
  private launchd: LaunchdStatus
  private externalPid: number | null = null
  private state: BridgeRuntimeState = 'disabled'
  private backoffAttempt = 0
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private readonly stopping = new Set<ManagedChild>()
  private queue: Promise<unknown> = Promise.resolve()
  private started = false
  private stopped = false
  private lastEmitKey = ''

  constructor(options: SupervisorOptions) {
    this.settings = options.settings
    this.deps = options.deps
    this.pluginRoot = options.pluginRoot ?? ''
    this.now = options.deps.now ?? (() => Date.now())
    this.backoffMs = options.deps.backoffMs?.length ? options.deps.backoffMs : DEFAULT_BACKOFF_MS
    this.stableMs = options.deps.stableMs ?? DEFAULT_STABLE_MS
    this.tickMs = options.deps.tickMs ?? DEFAULT_TICK_MS
    this.graceMs = options.deps.graceMs ?? DEFAULT_GRACE_MS
    this.killWaitMs = options.deps.killWaitMs ?? DEFAULT_KILL_WAIT_MS
    this.onStatus = options.onStatus
    this.log = options.log ?? (() => {})
    this.restarts = Math.max(0, Math.floor(options.initialRestarts ?? 0))
    this.lastExit = options.initialLastExit ?? null
    this.launchd = {
      label: this.settings.launchdLabel,
      loaded: false,
      checkedAt: 0,
      error: null
    }
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.exclusive(async () => {
      if (!this.stopped) await this.reconcile()
    })
    if (this.stopped) return
    this.tickTimer = setInterval(() => {
      void this.tick()
    }, this.tickMs)
    const timer = this.tickTimer as unknown as { unref?: () => void }
    if (typeof timer.unref === 'function') timer.unref()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    await this.exclusive(async () => {
      this.cancelRestartTimer()
      await this.stopChild()
      this.blockedReason = null
      this.state = 'disabled'
      this.emit()
    })
  }

  async setConfig(next: BridgeSettings): Promise<void> {
    const previous = this.settings
    this.settings = next
    await this.exclusive(async () => {
      if (this.stopped) return
      const envChanged =
        previous.botHome !== next.botHome ||
        JSON.stringify(buildChildEnv(previous, this.pluginRoot)) !==
          JSON.stringify(buildChildEnv(next, this.pluginRoot))
      if (envChanged && this.child) {
        // The bridge reads its settings from the child environment, so restart it to apply changes.
        await this.stopChild()
      }
      await this.reconcile()
    })
  }

  status(): RuntimeStatus {
    return {
      state: this.state,
      pid: typeof this.child?.pid === 'number' ? this.child.pid : null,
      restarts: this.restarts,
      startedAt: this.startedAt,
      lastExit: this.lastExit,
      nextRestartAt: this.nextRestartAt,
      lastError: this.lastError,
      blockedReason: this.blockedReason,
      launchd: { ...this.launchd },
      externalPid: this.externalPid
    }
  }

  /** Manual restart from the panel or command palette. Never touches launchd. */
  restart(): Promise<RestartOutcome> {
    return this.exclusive(async () => {
      if (!this.settings.manageBridge) {
        return {
          ok: false,
          reason: 'disabled',
          message: '管理开关 manageBridge 已关闭；插件不会启动或重启桥（由 launchd 托管的桥不受影响）。'
        }
      }
      if (!this.settings.botHome) {
        this.cancelRestartTimer()
        if (this.child) await this.stopChild()
        this.state = 'blocked'
        this.blockedReason = 'config'
        this.emit()
        return {
          ok: false,
          reason: 'config',
          message: '未配置 botHome（找不到唯一的桥脚本）；请在 Settings → Plugins → 飞书桥 中填写 botHome。'
        }
      }
      const probe = await this.probe()
      this.launchd = probe.launchd
      this.externalPid = probe.pids.find((pid) => pid !== this.child?.pid) ?? null
      if (probe.launchd.loaded || probe.launchd.error !== null) {
        if (this.child) await this.stopChild()
        this.cancelRestartTimer()
        this.state = 'blocked'
        this.blockedReason = 'launchd'
        this.emit()
        const detail = probe.launchd.loaded
          ? `检测到 launchd 服务 ${this.settings.launchdLabel} 仍在加载；请先 launchctl bootout 后再重启桥。`
          : `无法确认 launchd 状态（${probe.launchd.error}）；为避免双长连接，未启动桥。`
        return { ok: false, reason: 'launchd', message: detail }
      }
      if (this.externalPid !== null) {
        if (this.child) await this.stopChild()
        this.cancelRestartTimer()
        this.state = 'blocked'
        this.blockedReason = 'other-process'
        this.emit()
        return {
          ok: false,
          reason: 'other-process',
          message: `检测到另一个桥进程 (pid ${this.externalPid})；为避免双长连接，未重启。`
        }
      }
      this.cancelRestartTimer()
      this.backoffAttempt = 0
      this.blockedReason = null
      if (this.child) await this.stopChild()
      const spawned = this.spawnChild()
      if (!spawned) {
        return {
          ok: false,
          reason: 'spawn-failed',
          message: `启动桥失败：${this.lastError ?? '未知错误'}`
        }
      }
      const pid = this.status().pid
      return {
        ok: true,
        reason: null,
        message: pid !== null ? `已重启飞书桥 (pid ${pid})` : '已重启飞书桥'
      }
    })
  }

  private tick(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return this.exclusive(async () => {
      if (this.stopped) return
      await this.reconcile()
    })
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async probe(): Promise<{ launchd: LaunchdStatus; pids: number[] }> {
    const label = this.settings.launchdLabel
    let launchd: LaunchdStatus
    try {
      const result = await this.deps.checkLaunchd(label)
      launchd = {
        label,
        loaded: Boolean(result.loaded),
        checkedAt: this.now(),
        error: result.error ?? null
      }
    } catch (err) {
      launchd = {
        label,
        loaded: false,
        checkedAt: this.now(),
        error: errorMessage(err)
      }
    }
    let pids: number[] = []
    try {
      pids = await this.deps.findBridgePids(scriptPathFor(this.settings.botHome))
    } catch (err) {
      this.log(`findBridgePids failed: ${errorMessage(err)}`)
    }
    return { launchd, pids }
  }

  private async reconcile(): Promise<void> {
    if (this.stopped) return
    const probe = await this.probe()
    this.launchd = probe.launchd
    this.externalPid = probe.pids.find((pid) => pid !== this.child?.pid) ?? null
    const launchdConflict = probe.launchd.loaded || probe.launchd.error !== null

    if (!this.settings.manageBridge) {
      this.cancelRestartTimer()
      if (this.child) await this.stopChild()
      this.blockedReason = null
      this.state = 'disabled'
      this.emit()
      return
    }

    if (!this.settings.botHome) {
      if (this.child) await this.stopChild()
      this.cancelRestartTimer()
      this.blockedReason = 'config'
      this.state = 'blocked'
      this.emit()
      return
    }

    if (launchdConflict) {
      if (this.child) {
        this.log(`launchd ${this.settings.launchdLabel} is present; stopping managed bridge to avoid two long connections`)
        await this.stopChild()
      }
      this.cancelRestartTimer()
      this.blockedReason = 'launchd'
      this.state = 'blocked'
      this.emit()
      return
    }

    if (this.externalPid !== null) {
      if (this.child) {
        this.log(`another bridge pid ${this.externalPid} is present; stopping managed bridge`)
        await this.stopChild()
      }
      this.cancelRestartTimer()
      this.blockedReason = 'other-process'
      this.state = 'blocked'
      this.emit()
      return
    }

    this.blockedReason = null
    if (this.child) {
      this.state = 'running'
      this.emit()
      return
    }
    if (this.restartTimer !== null) {
      this.state = 'backoff'
      this.emit()
      return
    }
    this.spawnChild()
    // spawnChild emits.
  }

  private spawnChild(): boolean {
    if (this.stopped) return false
    this.cancelRestartTimer()
    this.blockedReason = null
    this.state = 'starting'
    const logPaths = botFilePaths(this.settings)
    let child: ManagedChild
    try {
      child = this.deps.spawnChild({
        command: PYTHON_COMMAND,
        args: childArgs(this.settings.botHome),
        env: buildChildEnv(this.settings, this.pluginRoot),
        cwd: this.settings.botHome,
        detached: true,
        outLog: logPaths.outLog,
        errLog: logPaths.errLog
      })
    } catch (err) {
      this.lastError = `spawn failed: ${errorMessage(err)}`
      this.log(this.lastError)
      this.scheduleBackoff()
      return false
    }
    this.child = child
    if (this.spawnedOnce || this.restarts > 0) this.restarts += 1
    this.spawnedOnce = true
    this.startedAt = this.now()
    this.lastError = null
    this.state = 'running'
    child.on('exit', (code: number | null, signal: string | null) => {
      this.handleChildExit(child, code ?? null, signal ?? null)
    })
    child.on('error', (err: Error) => {
      this.handleChildError(child, err)
    })
    this.log(`bridge spawned pid=${typeof child.pid === 'number' ? child.pid : '?'}`)
    this.emit()
    return true
  }

  private handleChildExit(child: ManagedChild, code: number | null, signal: string | null): void {
    if (this.child !== child) return
    const startedAt = this.startedAt
    const at = this.now()
    this.child = null
    this.startedAt = null
    if (this.stopping.delete(child)) return
    const ranFor = startedAt !== null ? at - startedAt : 0
    if (ranFor >= this.stableMs) this.backoffAttempt = 0
    this.lastExit = { code, signal, at }
    this.log(`bridge exited code=${code ?? 'null'} signal=${signal ?? 'null'}`)
    this.scheduleBackoff()
  }

  private handleChildError(child: ManagedChild, err: Error): void {
    if (this.child !== child) return
    const startedAt = this.startedAt
    const at = this.now()
    this.child = null
    this.startedAt = null
    this.lastError = `spawn error: ${errorMessage(err)}`
    this.log(this.lastError)
    if (this.stopping.delete(child)) return
    const ranFor = startedAt !== null ? at - startedAt : 0
    if (ranFor >= this.stableMs) this.backoffAttempt = 0
    this.scheduleBackoff()
  }

  private scheduleBackoff(): void {
    if (this.stopped) return
    this.cancelRestartTimer()
    if (!this.settings.manageBridge) {
      this.state = 'disabled'
      this.emit()
      return
    }
    const index = Math.min(this.backoffAttempt, this.backoffMs.length - 1)
    const delay = this.backoffMs[index]
    this.backoffAttempt += 1
    this.nextRestartAt = this.now() + delay
    this.state = 'backoff'
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.nextRestartAt = null
      if (this.stopped) return
      void this.tick()
    }, delay)
    this.emit()
  }

  private cancelRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.nextRestartAt = null
  }

  private async stopChild(): Promise<void> {
    const child = this.child
    this.cancelRestartTimer()
    if (!child) return
    this.stopping.add(child)
    this.state = 'stopping'
    let didExit = false
    const exited = new Promise<void>((resolve) => {
      const done = (): void => {
        didExit = true
        resolve()
      }
      child.once('exit', done)
      child.once('error', done)
    })
    try {
      this.deps.signalChild(child, 'SIGTERM')
    } catch (err) {
      this.log(`SIGTERM failed: ${errorMessage(err)}`)
    }
    await waitWithTimeout(exited, this.graceMs)
    if (!didExit && this.child === child) {
      try {
        this.deps.signalChild(child, 'SIGKILL')
      } catch (err) {
        this.log(`SIGKILL failed: ${errorMessage(err)}`)
      }
      await waitWithTimeout(exited, this.killWaitMs)
    }
    if (this.child === child) {
      this.child = null
      this.startedAt = null
    }
    this.stopping.delete(child)
  }

  private emit(): void {
    const status = this.status()
    const key = JSON.stringify({
      state: status.state,
      pid: status.pid,
      restarts: status.restarts,
      startedAt: status.startedAt,
      lastExit: status.lastExit,
      nextRestartAt: status.nextRestartAt,
      lastError: status.lastError,
      blockedReason: status.blockedReason,
      launchdLabel: status.launchd.label,
      launchdLoaded: status.launchd.loaded,
      launchdError: status.launchd.error,
      externalPid: status.externalPid
    })
    if (key === this.lastEmitKey) return
    this.lastEmitKey = key
    try {
      this.onStatus?.(status)
    } catch (err) {
      this.log(`onStatus failed: ${errorMessage(err)}`)
    }
  }
}
