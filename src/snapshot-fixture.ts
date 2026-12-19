import type { BridgeExit, BridgeRuntimeState, BridgeSnapshot } from './protocol'

export interface SnapshotOptions {
  now?: number
  state?: BridgeRuntimeState
  pid?: number | null
  restarts?: number
  manageBridge?: boolean
  launchdLoaded?: boolean
  launchdError?: string | null
  blockedReason?: 'launchd' | 'other-process' | null
  externalPid?: number | null
  lastExit?: BridgeExit | null
  lastError?: string | null
  nextRestartAt?: number | null
  botHome?: string
}

export const FIXTURE_NOW = 1_797_687_000_000 // 2026-12-19 21:30:00 +08:00

/** Deterministic snapshot for panel tests and `orca plugin check` scenarios. */
export function makeSnapshot(options: SnapshotOptions = {}): BridgeSnapshot {
  const now = options.now ?? FIXTURE_NOW
  const botHome = options.botHome ?? '/Users/wdz/.orca/bots/github'
  const manageBridge = options.manageBridge ?? false
  const state = options.state ?? (manageBridge ? 'running' : 'disabled')
  const launchdLoaded = options.launchdLoaded ?? false
  const pid = options.pid === undefined ? (state === 'running' ? 12345 : null) : options.pid
  return {
    now,
    settings: {
      botHome,
      manageBridge,
      launchdLabel: 'com.xiaozhi.feishu-bridge',
      automationId: 'bfddeffe-45c8-4107-97ab-09f6b9ebf351',
      ownerChatId: 'oc_cfd5693fa6af5ee498bc1c1fc73a7674',
      debounceSeconds: 5,
      sweepSeconds: 20,
      orcaCliCommand: '/usr/local/bin/orca',
      homeDir: '/Users/wdz',
      pathEnv: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      scriptPath: `${botHome}/scripts/feishu_bridge.py`
    },
    runtime: {
      state,
      pid,
      restarts: options.restarts ?? (state === 'running' ? 0 : 0),
      startedAt: state === 'running' ? now - 60_000 : null,
      lastExit: options.lastExit ?? null,
      nextRestartAt: options.nextRestartAt ?? null,
      lastError: options.lastError ?? null,
      blockedReason: options.blockedReason ?? null
    },
    launchd: {
      label: 'com.xiaozhi.feishu-bridge',
      loaded: launchdLoaded,
      checkedAt: now,
      error: options.launchdError ?? null
    },
    externalPid: options.externalPid ?? null,
    log: {
      path: `${botHome}/logs/feishu-bridge.log`,
      exists: true,
      size: 96,
      mtimeMs: now - 1000,
      tail: [
        '2026-12-19 20:57:02 sticky topic for om_abc: alpha',
        '2026-12-19 20:57:02 queued om_abc',
        '2026-12-19 20:57:07 triggering run for 1 message(s): om_abc'
      ].join('\n'),
      error: null
    },
    sweep: {
      path: `${botHome}/logs/feishu-bridge-sweep.json`,
      exists: true,
      lastCheckMs: now - 4000,
      ageSeconds: 4,
      stale: false,
      expectedSeconds: 20,
      error: null
    },
    topics: {
      path: `${botHome}/feishu/topics.json`,
      exists: true,
      total: 3,
      active: 2,
      archived: 1,
      updatedAt: '2026-12-19T21:14:03',
      recent: [
        { slug: 'alpha', name: '主题 Alpha', lastActive: '2026-12-19T09:00:00' },
        { slug: 'beta', name: '主题 Beta', lastActive: '2026-12-18T09:00:00' }
      ],
      error: null
    }
  }
}
