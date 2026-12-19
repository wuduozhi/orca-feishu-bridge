// `orca plugin check` renders the panel once per scenario, each with the plugin's worker on a
// fresh stand-in host. requests are stubbed so the panel sees each state; the real worker stays
// on manageBridge=false with a nonexistent botHome so it never spawns anything during a check.
import { defineCheck, hostError } from 'orca/testing'
import { FIXTURE_NOW, makeSnapshot } from './snapshot-fixture'

const SAFE_HOST = {
  capabilities: ['settings:own', 'storage:own'],
  settings: {
    botHome: '/tmp/orca-feishu-bridge-check-nonexistent',
    manageBridge: false,
    launchdLabel: 'com.example.orca-feishu-check-none',
    automationId: '00000000-0000-0000-0000-000000000000',
    // Keep the worker's chat refresh from ever finding the real lark-cli during a check.
    pathEnv: '/tmp/orca-feishu-bridge-check-no-bin',
    homeDir: '/tmp/orca-feishu-bridge-check-no-home'
  }
}

export default defineCheck({
  running: {
    ...SAFE_HOST,
    requests: {
      'bridge.status': () => makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 }),
      'bridge.restart': () => ({
        ok: true,
        reason: null,
        message: '已重启飞书桥 (pid 22222)',
        snapshot: makeSnapshot({
          now: FIXTURE_NOW + 1000,
          state: 'running',
          manageBridge: true,
          pid: 22222,
          restarts: 1
        })
      })
    }
  },
  launchdBlocked: {
    ...SAFE_HOST,
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'blocked',
          manageBridge: true,
          launchdLoaded: true,
          blockedReason: 'launchd'
        })
    }
  },
  disabledOffline: {
    ...SAFE_HOST,
    requests: {
      'bridge.status': () => makeSnapshot({ state: 'disabled', manageBridge: false })
    }
  },
  backoff: {
    ...SAFE_HOST,
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'backoff',
          manageBridge: true,
          pid: null,
          restarts: 2,
          lastExit: { code: 1, signal: null, at: FIXTURE_NOW - 10000 },
          nextRestartAt: FIXTURE_NOW + 4000,
          lastError: 'spawn error: ENOENT'
        })
    }
  },
  botHomeMissing: {
    ...SAFE_HOST,
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'blocked',
          manageBridge: true,
          pid: null,
          botHome: '',
          blockedReason: 'config'
        })
    }
  },
  chatError: {
    ...SAFE_HOST,
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'running',
          manageBridge: true,
          pid: 12345,
          chat: { error: 'lark-cli 超时（10 秒）' }
        })
    }
  },
  loadError: {
    ...SAFE_HOST,
    requests: {
      'bridge.status': () => {
        throw hostError('action_failed', 'worker unavailable')
      }
    }
  }
})
