import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { FIXTURE_NOW, makeSnapshot } from './snapshot-fixture'

function dump(view: { tree(): unknown }): string {
  return JSON.stringify(view.tree())
}

test('renders a running bridge, log tail, sweep and topics, and restarts on press', async () => {
  let current = makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 })
  let restartCalls = 0
  const host = mockHost({
    requests: {
      'bridge.status': () => current,
      'bridge.restart': () => {
        restartCalls += 1
        current = makeSnapshot({
          now: current.now + 1000,
          state: 'running',
          manageBridge: true,
          pid: 54321,
          restarts: 1
        })
        return { ok: true, reason: null, message: '已重启飞书桥 (pid 54321)', snapshot: current }
      }
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('在线'))
  assert.ok(tree.includes('12345'))
  assert.ok(tree.includes('queued om_abc'))
  assert.ok(tree.includes('正常'))
  assert.ok(tree.includes('主题 Alpha'))
  assert.ok(tree.includes('管理开关'))

  await view.press({ text: '重启桥' })
  assert.equal(restartCalls, 1)
  const after = dump(view)
  assert.ok(after.includes('54321'))
  assert.ok(after.includes('已重启飞书桥 (pid 54321)'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows disabled state with restart disabled and updates on refresh', async () => {
  let current = makeSnapshot({ state: 'disabled', manageBridge: false })
  const host = mockHost({
    requests: {
      'bridge.status': () => current,
      'bridge.restart': () => {
        throw new Error('must not be called while disabled')
      }
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('离线'))
  assert.ok(tree.includes('manageBridge=false'))
  assert.ok(tree.includes('桥未运行'))
  assert.ok(tree.includes('"disabled":true'))

  current = makeSnapshot({
    now: current.now + 1000,
    state: 'disabled',
    manageBridge: false,
    launchdLoaded: true
  })
  await view.press({ text: '刷新' })
  const after = dump(view)
  assert.ok(after.includes('在线 (launchd)'))
  assert.ok(after.includes('当前由 launchd 托管'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows a blocking callout when launchd holds the bridge', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'blocked',
          manageBridge: true,
          launchdLoaded: true,
          blockedReason: 'launchd'
        })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('未启动'))
  assert.ok(tree.includes('launchctl bootout'))
  assert.ok(tree.includes('自动'))
  assert.ok(tree.includes('"disabled":true'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows another bridge process conflict and backoff guidance', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'blocked',
          manageBridge: true,
          blockedReason: 'other-process',
          externalPid: 4242
        })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('4242'))
  assert.ok(tree.includes('其他桥进程'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('updates from worker bridge.changed posts', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () => makeSnapshot({ state: 'running', manageBridge: true, pid: 111 })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(dump(view).includes('111'))
  await view.post(
    'bridge.changed',
    makeSnapshot({ now: FIXTURE_NOW + 1000, state: 'running', manageBridge: true, pid: 222, restarts: 3 })
  )
  const after = dump(view)
  assert.ok(after.includes('222'))
  assert.ok(after.includes('3'))
  await view.unmount()
})

test('surfaces status request errors', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () => {
        throw hostError('action_failed', 'worker unavailable')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  const tree = dump(view)
  assert.ok(tree.includes('读取状态失败'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('restart failure is shown without updating the snapshot', async () => {
  const current = makeSnapshot({ state: 'running', manageBridge: true, pid: 333 })
  const host = mockHost({
    requests: {
      'bridge.status': () => current,
      'bridge.restart': () => {
        throw hostError('timeout', 'restart timed out')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: '重启桥' })
  await view.settled()
  const tree = dump(view)
  assert.ok(tree.includes('重启失败'))
  assert.ok(tree.includes('333'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
