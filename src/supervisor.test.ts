import { assert, test } from 'orca/testing'
import { DEFAULT_SETTINGS, type BridgeSettings } from './settings'
import {
  BridgeSupervisor,
  type LaunchdCheckResult,
  type ManagedChild,
  type SpawnChildOptions,
  type SupervisorDeps
} from './supervisor'

class FakeChild {
  static nextPid = 2000
  readonly pid: number
  readonly signals: string[] = []
  private listeners = new Map<string, Array<(...args: any[]) => void>>()

  constructor() {
    this.pid = FakeChild.nextPid++
  }

  on(event: string, fn: (...args: any[]) => void): this {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
    return this
  }

  once(event: string, fn: (...args: any[]) => void): this {
    const wrap = (...args: any[]): void => {
      this.off(event, wrap)
      fn(...args)
    }
    return this.on(event, wrap)
  }

  off(event: string, fn: (...args: any[]) => void): void {
    const list = this.listeners.get(event)
    if (!list) return
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }

  emit(event: string, ...args: any[]): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args)
  }

  kill(signal?: string): boolean {
    this.signals.push(signal ?? 'SIGTERM')
    this.emit('exit', null, signal ?? 'SIGTERM')
    return true
  }
}

interface FakeHarness {
  deps: SupervisorDeps
  spawned: FakeChild[]
  spawnOptions: SpawnChildOptions[]
  setLaunchd: (next: LaunchdCheckResult) => void
  setPids: (next: number[]) => void
}

function makeHarness(overrides: Partial<SupervisorDeps> = {}): FakeHarness {
  const spawned: FakeChild[] = []
  const spawnOptions: SpawnChildOptions[] = []
  let launchd: LaunchdCheckResult = { loaded: false, error: null }
  let pids: number[] = []
  const defaults: SupervisorDeps = {
    spawnChild: (options) => {
      spawnOptions.push(options)
      const child = new FakeChild()
      spawned.push(child)
      return child as unknown as ManagedChild
    },
    checkLaunchd: async () => launchd,
    findBridgePids: async () => pids,
    signalChild: (child, signal) => {
      ;(child as unknown as FakeChild).kill(signal)
    },
    backoffMs: [25, 120],
    stableMs: 200,
    tickMs: 10,
    graceMs: 30,
    killWaitMs: 20
  }
  return {
    deps: { ...defaults, ...overrides },
    spawned,
    spawnOptions,
    setLaunchd: (next) => {
      launchd = next
    },
    setPids: (next) => {
      pids = next
    }
  }
}

const TEST_BOT_HOME = '/tmp/orca-feishu-test-bot'

function settings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
  return {
    ...DEFAULT_SETTINGS,
    botHome: TEST_BOT_HOME,
    automationId: 'auto-test',
    ownerChatId: 'oc_test',
    ownerOpenId: 'ou_test',
    homeDir: '/tmp',
    pathEnv: '/usr/bin:/bin',
    ...overrides
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('disabled mode never spawns and observes launchd instead', async () => {
  const harness = makeHarness()
  harness.setLaunchd({ loaded: true, error: null })
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: false }),
    deps: harness.deps,
    onStatus: () => {}
  })
  try {
    await supervisor.start()
    await sleep(40)
    assert.equal(harness.spawned.length, 0)
    const status = supervisor.status()
    assert.equal(status.state, 'disabled')
    assert.equal(status.launchd.loaded, true)
    assert.equal(status.blockedReason, null)
    assert.equal(status.pid, null)
  } finally {
    await supervisor.stop()
  }
})

test('blocks with config reason when botHome is unset and never spawns', async () => {
  const harness = makeHarness()
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true, botHome: '' }),
    deps: harness.deps,
    onStatus: () => {}
  })
  try {
    await supervisor.start()
    await sleep(40)
    assert.equal(harness.spawned.length, 0)
    const status = supervisor.status()
    assert.equal(status.state, 'blocked')
    assert.equal(status.blockedReason, 'config')
    assert.equal(status.pid, null)
    const outcome = await supervisor.restart()
    assert.equal(outcome.ok, false)
    assert.equal(outcome.reason, 'config')
    assert.equal(harness.spawned.length, 0)
  } finally {
    await supervisor.stop()
  }
})

test('blocks while launchd is loaded, then spawns with the plist environment once it clears', async () => {
  const harness = makeHarness()
  harness.setLaunchd({ loaded: true, error: null })
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    assert.equal(harness.spawned.length, 0)
    assert.equal(supervisor.status().state, 'blocked')
    assert.equal(supervisor.status().blockedReason, 'launchd')

    harness.setLaunchd({ loaded: false, error: null })
    await waitFor(() => harness.spawned.length === 1)
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(supervisor.status().restarts, 0)
    assert.equal(supervisor.status().pid, harness.spawned[0].pid)

    const options = harness.spawnOptions[0]
    assert.equal(options.command, '/usr/bin/python3')
    assert.deepEqual(options.args, ['-I', `${TEST_BOT_HOME}/scripts/feishu_bridge.py`])
    assert.equal(options.cwd, TEST_BOT_HOME)
    assert.equal(options.detached, true)
    assert.equal(options.outLog, `${TEST_BOT_HOME}/logs/feishu-bridge.out.log`)
    assert.equal(options.errLog, `${TEST_BOT_HOME}/logs/feishu-bridge.err.log`)
    assert.deepEqual(options.env, {
      FEISHU_AUTOMATION_ID: 'auto-test',
      FEISHU_DEBOUNCE_SECONDS: String(DEFAULT_SETTINGS.debounceSeconds),
      FEISHU_OWNER_CHAT_ID: 'oc_test',
      FEISHU_OWNER_OPEN_ID: 'ou_test',
      FEISHU_SWEEP_SECONDS: String(DEFAULT_SETTINGS.sweepSeconds),
      HOME: '/tmp',
      ORCA_CLI_COMMAND: DEFAULT_SETTINGS.orcaCliCommand,
      PATH: '/usr/bin:/bin'
    })
  } finally {
    await supervisor.stop()
  }
})

test('a failing launchd probe also blocks startup', async () => {
  const harness = makeHarness()
  harness.setLaunchd({ loaded: false, error: 'launchctl timed out' })
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    assert.equal(harness.spawned.length, 0)
    assert.equal(supervisor.status().state, 'blocked')
    assert.equal(supervisor.status().blockedReason, 'launchd')
    assert.equal(supervisor.status().launchd.error, 'launchctl timed out')
  } finally {
    await supervisor.stop()
  }
})

test('stops its own child if launchd appears while running and resumes after it clears', async () => {
  const harness = makeHarness()
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(harness.spawned.length, 1)

    harness.setLaunchd({ loaded: true, error: null })
    await waitFor(() => supervisor.status().state === 'blocked')
    assert.equal(supervisor.status().blockedReason, 'launchd')
    assert.deepEqual(harness.spawned[0].signals, ['SIGTERM'])
    await sleep(45)
    assert.equal(harness.spawned.length, 1, 'no respawn while launchd is loaded')

    harness.setLaunchd({ loaded: false, error: null })
    await waitFor(() => harness.spawned.length === 2)
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(supervisor.status().restarts, 1)
  } finally {
    await supervisor.stop()
  }
})

test('blocks while another bridge process is present', async () => {
  const harness = makeHarness()
  harness.setPids([4242])
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await sleep(30)
    assert.equal(harness.spawned.length, 0)
    assert.equal(supervisor.status().state, 'blocked')
    assert.equal(supervisor.status().blockedReason, 'other-process')
    assert.equal(supervisor.status().externalPid, 4242)

    harness.setPids([])
    await waitFor(() => harness.spawned.length === 1)
    assert.equal(supervisor.status().blockedReason, null)
  } finally {
    await supervisor.stop()
  }
})

test('restarts an exited child with increasing backoff and updates lastExit', async () => {
  const harness = makeHarness({ backoffMs: [25, 120], stableMs: 500 })
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => harness.spawned.length === 1)
    harness.spawned[0].emit('exit', 1, null)
    await waitFor(() => supervisor.status().state === 'backoff')
    const first = supervisor.status()
    assert.deepEqual(first.lastExit?.code, 1)
    assert.equal(first.lastExit?.signal, null)
    assert.ok(first.nextRestartAt !== null)
    const delay1 = (first.nextRestartAt as number) - (first.lastExit?.at as number)
    assert.ok(delay1 >= 20 && delay1 <= 60, `first delay ${delay1}`)

    await waitFor(() => harness.spawned.length === 2)
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(supervisor.status().restarts, 1)

    harness.spawned[1].emit('exit', null, 'SIGKILL')
    await waitFor(() => supervisor.status().state === 'backoff')
    const second = supervisor.status()
    assert.equal(second.lastExit?.code, null)
    assert.equal(second.lastExit?.signal, 'SIGKILL')
    const delay2 = (second.nextRestartAt as number) - (second.lastExit?.at as number)
    assert.ok(delay2 >= 110, `second delay ${delay2}`)
  } finally {
    await supervisor.stop()
  }
})

test('a child that stays up resets the backoff sequence', async () => {
  const harness = makeHarness({ backoffMs: [25, 150], stableMs: 50, tickMs: 10 })
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => harness.spawned.length === 1)
    await sleep(75)
    harness.spawned[0].emit('exit', 1, null)
    await waitFor(() => supervisor.status().state === 'backoff')
    const status = supervisor.status()
    const delay = (status.nextRestartAt as number) - (status.lastExit?.at as number)
    assert.ok(delay >= 20 && delay <= 70, `reset delay should be the first backoff, got ${delay}`)
  } finally {
    await supervisor.stop()
  }
})

test('spawn errors fall into backoff with lastError and retry', async () => {
  const harness = makeHarness()
  harness.deps.spawnChild = () => {
    const child = new FakeChild()
    harness.spawned.push(child)
    queueMicrotask(() => child.emit('error', new Error('spawn ENOENT')))
    return child as unknown as ManagedChild
  }
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => supervisor.status().state === 'backoff')
    assert.ok((supervisor.status().lastError ?? '').includes('spawn ENOENT'))
    assert.equal(harness.spawned.length, 1)
    assert.ok(supervisor.status().nextRestartAt !== null)
  } finally {
    await supervisor.stop()
  }
})

test('synchronous spawn throw is caught and backed off', async () => {
  const harness = makeHarness()
  harness.deps.spawnChild = () => {
    throw new Error('no such directory')
  }
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    assert.equal(supervisor.status().state, 'backoff')
    assert.ok((supervisor.status().lastError ?? '').includes('spawn failed'))
    assert.ok(supervisor.status().nextRestartAt !== null)
  } finally {
    await supervisor.stop()
  }
})

test('manual restart refuses when disabled or launchd-loaded, and replaces the child otherwise', async () => {
  const disabledHarness = makeHarness()
  const disabledSupervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: false }),
    deps: disabledHarness.deps
  })
  try {
    await disabledSupervisor.start()
    const result = await disabledSupervisor.restart()
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'disabled')
    assert.equal(disabledHarness.spawned.length, 0)
  } finally {
    await disabledSupervisor.stop()
  }

  const blockedHarness = makeHarness()
  blockedHarness.setLaunchd({ loaded: true, error: null })
  const blockedSupervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: blockedHarness.deps
  })
  try {
    await blockedSupervisor.start()
    const result = await blockedSupervisor.restart()
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'launchd')
    assert.equal(blockedHarness.spawned.length, 0)
  } finally {
    await blockedSupervisor.stop()
  }

  const harness = makeHarness()
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => supervisor.status().state === 'running')
    const firstPid = supervisor.status().pid
    const result = await supervisor.restart()
    assert.equal(result.ok, true)
    assert.equal(result.reason, null)
    assert.equal(harness.spawned.length, 2)
    assert.deepEqual(harness.spawned[0].signals, ['SIGTERM'])
    assert.notEqual(supervisor.status().pid, firstPid)
    assert.equal(supervisor.status().restarts, 1)
    assert.equal(supervisor.status().state, 'running')
  } finally {
    await supervisor.stop()
  }
})

test('manual restart refuses while another bridge process exists', async () => {
  const harness = makeHarness()
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => supervisor.status().state === 'running')
    harness.setPids([4242])
    const result = await supervisor.restart()
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'other-process')
    assert.equal(harness.spawned.length, 1)
    assert.deepEqual(harness.spawned[0].signals, ['SIGTERM'])
  } finally {
    await supervisor.stop()
  }
})

test('escalates to SIGKILL when the child ignores SIGTERM', async () => {
  const harness = makeHarness()
  harness.deps.signalChild = (child, signal) => {
    const fake = child as unknown as FakeChild
    fake.signals.push(signal)
    if (signal === 'SIGKILL') fake.emit('exit', null, signal)
  }
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  await supervisor.start()
  await waitFor(() => supervisor.status().state === 'running')
  await supervisor.stop()
  assert.deepEqual(harness.spawned[0].signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(supervisor.status().state, 'disabled')
  assert.equal(supervisor.status().pid, null)
})

test('setConfig stops/starts as manageBridge and botHome change, preserving counters', async () => {
  const harness = makeHarness()
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(harness.spawned.length, 1)

    await supervisor.setConfig(settings({ manageBridge: false }))
    assert.equal(supervisor.status().state, 'disabled')
    assert.deepEqual(harness.spawned[0].signals, ['SIGTERM'])

    await supervisor.setConfig(settings({ manageBridge: true }))
    await waitFor(() => harness.spawned.length === 2)
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(supervisor.status().restarts, 1)

    await supervisor.setConfig(settings({ manageBridge: true, botHome: '/tmp/other-bot' }))
    await waitFor(() => harness.spawned.length === 3)
    assert.deepEqual(harness.spawnOptions[2].args, ['-I', '/tmp/other-bot/scripts/feishu_bridge.py'])
    assert.equal(harness.spawnOptions[2].cwd, '/tmp/other-bot')
    assert.equal(supervisor.status().restarts, 2)
  } finally {
    await supervisor.stop()
  }
})

test('emits status changes without spamming on identical updates', async () => {
  const harness = makeHarness()
  const emitted: string[] = []
  harness.setLaunchd({ loaded: true, error: null })
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: false }),
    deps: harness.deps,
    onStatus: (status) => emitted.push(`${status.state}:${status.launchd.loaded}`)
  })
  try {
    await supervisor.start()
    await sleep(60)
    assert.ok(emitted.length >= 1)
    assert.equal(new Set(emitted).size, emitted.length, 'no duplicate state emissions')
  } finally {
    await supervisor.stop()
  }
})

test('setConfig restarts the child when child-env settings change', async () => {
  const harness = makeHarness()
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps
  })
  try {
    await supervisor.start()
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(harness.spawned.length, 1)

    // Explicit personal settings change the child env -> restart so the bridge picks them up.
    await supervisor.setConfig(
      settings({
        manageBridge: true,
        personalWatchEnabled: true,
        explicitKeys: ['personalWatch.enabled']
      })
    )
    await waitFor(() => harness.spawned.length === 2)
    await waitFor(() => supervisor.status().state === 'running')
    assert.deepEqual(harness.spawned[0].signals, ['SIGTERM'])
    assert.equal(harness.spawnOptions[1].env.FEISHU_PERSONAL_WATCH_ENABLED, '1')

    // A supervisor-only setting (launchdLabel) does not restart the child.
    await supervisor.setConfig(
      settings({
        manageBridge: true,
        launchdLabel: 'com.example.test',
        personalWatchEnabled: true,
        explicitKeys: ['personalWatch.enabled']
      })
    )
    await sleep(40)
    assert.equal(harness.spawned.length, 2)
  } finally {
    await supervisor.stop()
  }
})

test('forwards the plugin root as FEISHU_QA_SCRIPT for the built-in orca_qa.py', async () => {
  const harness = makeHarness()
  const supervisor = new BridgeSupervisor({
    settings: settings({ manageBridge: true }),
    deps: harness.deps,
    pluginRoot: '/opt/orca/plugins/feishu-bridge'
  })
  try {
    await supervisor.start()
    await waitFor(() => supervisor.status().state === 'running')
    assert.equal(
      harness.spawnOptions[0].env.FEISHU_QA_SCRIPT,
      '/opt/orca/plugins/feishu-bridge/bridge/orca_qa.py'
    )
  } finally {
    await supervisor.stop()
  }
})
