import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BridgeSnapshot, RestartResult } from './protocol'
import * as main from './worker'

const CAPS = ['settings:own', 'storage:own'] as const
const COMMANDS = ['feishu-bridge.restart', 'feishu-bridge.show-status'] as const
const SLEEP_SCRIPT = 'import time\ntime.sleep(60)\n'

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function isAlive(pid: number): boolean {
  const kill = process.kill as unknown as (pid: number, signal?: number) => boolean
  try {
    kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function makeBotHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-worker-'))
  await fs.mkdir(path.join(dir, 'logs'), { recursive: true })
  await fs.mkdir(path.join(dir, 'feishu'), { recursive: true })
  const nowSec = Date.now() / 1000
  await fs.writeFile(
    path.join(dir, 'logs', 'feishu-bridge.log'),
    [
      '2026-12-19 20:00:00 bridge starting',
      '2026-12-19 20:00:01 consumer started pid=111',
      '2026-12-19 20:05:00 queued om_abc'
    ].join('\n') + '\n',
    'utf8'
  )
  await fs.writeFile(
    path.join(dir, 'logs', 'feishu-bridge-sweep.json'),
    JSON.stringify({ last_check: nowSec - 4 }),
    'utf8'
  )
  await fs.writeFile(
    path.join(dir, 'feishu', 'topics.json'),
    JSON.stringify({
      version: 1,
      updated_at: '2026-12-19T21:14:03',
      topics: [
        { slug: 'alpha', name: '主题 Alpha', archived: false, last_active: '2026-12-19T09:00:00' },
        { slug: 'beta', name: '主题 Beta', archived: false, last_active: '2026-12-18T09:00:00' },
        { slug: 'old', name: '旧主题', archived: true, last_active: '2026-12-10T09:00:00' }
      ]
    }),
    'utf8'
  )
  return dir
}

test('explicit manageBridge=false reports a disabled snapshot and refuses restart without spawning', async () => {
  const botHome = await makeBotHome()
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome,
      manageBridge: false,
      launchdLabel: 'com.example.orca-feishu-test-none',
      sweepSeconds: 20
    },
    storage: { stats: { restarts: 2, lastExit: { code: 1, signal: null, at: 1000 } } }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    const snapshot = await worker.request('bridge.status')
    assert.equal(snapshot.settings.botHome, botHome)
    assert.equal(snapshot.settings.manageBridge, false)
    assert.equal(snapshot.settings.scriptPath, path.join(botHome, 'scripts', 'feishu_bridge.py'))
    assert.equal(snapshot.runtime.state, 'disabled')
    assert.equal(snapshot.runtime.pid, null)
    assert.equal(snapshot.runtime.restarts, 2)
    assert.equal(snapshot.runtime.lastExit?.code, 1)
    assert.equal(snapshot.launchd.label, 'com.example.orca-feishu-test-none')
    assert.equal(snapshot.launchd.loaded, false)
    assert.equal(snapshot.launchd.error, null)
    assert.equal(snapshot.externalPid, null)
    assert.equal(snapshot.log.exists, true)
    assert.ok(snapshot.log.tail.includes('queued om_abc'))
    assert.equal(snapshot.sweep.exists, true)
    assert.equal(snapshot.sweep.stale, false)
    assert.ok((snapshot.sweep.ageSeconds ?? 99) < 30)
    assert.equal(snapshot.topics.total, 3)
    assert.equal(snapshot.topics.active, 2)
    assert.equal(snapshot.topics.archived, 1)
    assert.equal(snapshot.topics.recent[0].slug, 'alpha')

    const barCalls = host.calls
      .filter((call) => call.method === 'statusBar.update')
      .map((call) => call.params as { id: string; text: string; tone: string; tooltip: string })
    assert.ok(barCalls.length >= 1)
    const lastBar = barCalls[barCalls.length - 1]
    assert.equal(lastBar.id, 'bridge-status')
    assert.equal(lastBar.text, '飞书: 离线')
    assert.equal(lastBar.tone, 'neutral')

    const statusText = await worker.command('feishu-bridge.show-status')
    assert.equal(typeof statusText, 'string')
    assert.ok((statusText as string).includes('飞书桥'))
    assert.ok((statusText as string).includes(botHome))
    assert.ok((statusText as string).includes('主题: 3 个（活跃 2 / 归档 1）'))
    assert.ok((statusText as string).includes('离线'))

    const refused = await worker.request('bridge.restart')
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'disabled')
    assert.ok(refused.message.includes('manageBridge'))
    assert.equal(refused.snapshot.settings.botHome, botHome)
    assert.equal(refused.snapshot.runtime.state, 'disabled')

    const commandResult = await worker.command('feishu-bridge.restart')
    assert.equal(typeof commandResult, 'string')
    assert.ok((commandResult as string).includes('manageBridge'))

    // No launchd bridge and no child were started by the worker.
    assert.equal(refused.snapshot.runtime.pid, null)
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('missing manageBridge setting defaults to managed and starts a harmless bridge script', async () => {
  const botHome = await makeBotHome()
  await fs.mkdir(path.join(botHome, 'scripts'), { recursive: true })
  await fs.writeFile(path.join(botHome, 'scripts', 'feishu_bridge.py'), SLEEP_SCRIPT, 'utf8')
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome,
      launchdLabel: 'com.example.orca-feishu-test-none'
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  let pid: number | null = null
  try {
    await waitFor(async () => {
      const snapshot: BridgeSnapshot = await worker.request('bridge.status')
      return snapshot.runtime.state === 'running' && snapshot.runtime.pid !== null
    })
    const snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.settings.manageBridge, true)
    assert.equal(snapshot.runtime.state, 'running')
    assert.ok((snapshot.runtime.pid ?? 0) > 0)
    pid = snapshot.runtime.pid
    assert.equal(snapshot.runtime.restarts, 0)
    assert.equal(snapshot.runtime.lastExit, null)
    assert.equal(snapshot.settings.debounceSeconds, 5)
    assert.equal(snapshot.settings.sweepSeconds, 20)
    assert.equal(snapshot.settings.automationId, 'bfddeffe-45c8-4107-97ab-09f6b9ebf351')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    if (pid !== null) await waitFor(() => !isAlive(pid as number))
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('reports missing files gracefully', async () => {
  const botHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-empty-'))
  const host = mockHost({
    capabilities: [...CAPS],
    settings: { botHome, manageBridge: false, launchdLabel: 'com.example.orca-feishu-test-none' }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    const snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.log.exists, false)
    assert.equal(snapshot.log.tail, '')
    assert.equal(snapshot.log.error, null)
    assert.equal(snapshot.sweep.exists, false)
    assert.equal(snapshot.topics.exists, false)
    assert.equal(snapshot.topics.total, 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('deactivate is idempotent', async () => {
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome: '/tmp/orca-feishu-nonexistent',
      manageBridge: false,
      launchdLabel: 'com.example.orca-feishu-test-none'
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  await worker.deactivate()
  await main.deactivate()
  const result: RestartResult = await (async () => {
    try {
      return await worker.request('bridge.restart')
    } catch {
      return { ok: false, reason: 'disabled', message: 'deactivated', snapshot: {} as BridgeSnapshot }
    }
  })()
  assert.equal(result.ok, false)
})
