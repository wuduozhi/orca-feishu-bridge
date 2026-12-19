// Shared panel <-> worker contract and snapshot shapes. Nothing here listens on the
// network: every field comes from the local bot home files or the supervised child.

export type BridgeRuntimeState =
  | 'disabled'
  | 'starting'
  | 'running'
  | 'backoff'
  | 'blocked'
  | 'stopping'
  | 'error'

export interface BridgeExit {
  code: number | null
  signal: string | null
  at: number
}

export interface BridgeSettingsView {
  botHome: string
  manageBridge: boolean
  launchdLabel: string
  automationId: string
  ownerChatId: string
  debounceSeconds: number
  sweepSeconds: number
  orcaCliCommand: string
  homeDir: string
  pathEnv: string
  /** Absolute path of the Python script the supervisor runs. */
  scriptPath: string
}

export interface BridgeRuntimeView {
  state: BridgeRuntimeState
  pid: number | null
  /** Every restart since the plugin first tracked this bridge (persisted in storage). */
  restarts: number
  startedAt: number | null
  lastExit: BridgeExit | null
  nextRestartAt: number | null
  lastError: string | null
  blockedReason: 'launchd' | 'other-process' | null
}

export interface BridgeLogView {
  path: string
  exists: boolean
  size: number
  mtimeMs: number | null
  /** Last lines of logs/feishu-bridge.log, capped well below Orca's 16 KiB text limit. */
  tail: string
  error: string | null
}

export interface BridgeSweepView {
  path: string
  exists: boolean
  lastCheckMs: number | null
  ageSeconds: number | null
  stale: boolean
  expectedSeconds: number
  error: string | null
}

export interface BridgeTopicSummary {
  slug: string
  name: string
  lastActive: string | null
}

export interface BridgeTopicsView {
  path: string
  exists: boolean
  total: number
  active: number
  archived: number
  updatedAt: string | null
  recent: BridgeTopicSummary[]
  error: string | null
}

export type BridgeChatKind = 'text' | 'post' | 'other'

export interface BridgeChatMessage {
  messageId: string
  /** Time as lark-cli formats it ("YYYY-MM-DD HH:MM"). */
  time: string
  /** "owner", "bot", or the sender's display name. */
  sender: string
  kind: BridgeChatKind
  /** Readable text, control characters stripped and truncated to 500 characters. */
  text: string
  isReply: boolean
}

export interface BridgeChatView {
  chatId: string
  /** Epoch ms of the last successful fetch, or null before the first success. */
  fetchedAt: number | null
  /** Oldest first; at most 30 non-deleted messages of the owner DM with the bot. */
  messages: BridgeChatMessage[]
  /** Last fetch error (safe text, never message bodies); messages keep the last good data. */
  error: string | null
}

export interface BridgeSnapshot {
  now: number
  settings: BridgeSettingsView
  runtime: BridgeRuntimeView
  launchd: {
    label: string
    loaded: boolean
    checkedAt: number
    error: string | null
  }
  /** A bridge Python process that is not the one this plugin spawned, if any. */
  externalPid: number | null
  log: BridgeLogView
  sweep: BridgeSweepView
  topics: BridgeTopicsView
  chat: BridgeChatView
}

export interface RestartResult {
  ok: boolean
  reason: 'disabled' | 'launchd' | 'other-process' | 'spawn-failed' | null
  message: string
  snapshot: BridgeSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    /** Current runtime, launchd, log tail, sweep, topics and chat history. Pass `refreshChat` to fetch chat now. */
    'bridge.status': { input: { refreshChat?: boolean } | undefined; output: BridgeSnapshot }
    /** Restart the supervised bridge. Refused unless manageBridge is on and no launchd bridge is loaded. */
    'bridge.restart': { output: RestartResult }
  }
  interface PluginPanelEvents {
    /** Pushed when runtime state or one of the watched bot-home files changes. */
    'bridge.changed': BridgeSnapshot
  }
}
