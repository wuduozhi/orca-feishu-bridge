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

/** Where an auto-detectable setting value came from (shown in the panel). */
export type BridgeSettingSource =
  | 'setting'
  | 'detected'
  | 'topics'
  | 'bridge-config'
  | 'cache'
  | 'lark-cli'
  | 'environment'
  | 'missing'
  | 'ambiguous'

export interface BridgeSettingsResolution {
  botHome: BridgeSettingSource
  ownerChatId: BridgeSettingSource
  ownerOpenId: BridgeSettingSource
  automationId: BridgeSettingSource
  homeDir: BridgeSettingSource
  pathEnv: BridgeSettingSource
  botHomeError: string | null
  ownerOpenIdError: string | null
  automationIdError: string | null
}

export interface BridgeSettingsView {
  botHome: string
  manageBridge: boolean
  launchdLabel: string
  automationId: string
  ownerChatId: string
  ownerOpenId: string
  debounceSeconds: number
  sweepSeconds: number
  orcaCliCommand: string
  homeDir: string
  pathEnv: string
  personalWatchEnabled: boolean
  pollSeconds: number
  watchP2P: boolean
  watchGroups: boolean
  maxChats: number
  orcaQaCommand: string
  qaPrompt: string
  qaPromptFile: string
  qaDomain: string
  qaExample: string
  autoSendEnabled: boolean
  autoSendDryRun: boolean
  autoSendMinConfidence: string
  autoSendAllowedChats: string
  autoSendDenyKeywords: string
  autoSendMaxPerHour: number
  reactionEmojis: string
  draftStore: string
  stateDir: string
  /** Absolute path of the Python script the supervisor runs ('' when botHome is unset). */
  scriptPath: string
  /** Sources and errors of resolved/auto-detected settings. */
  resolution: BridgeSettingsResolution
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
  blockedReason: 'launchd' | 'other-process' | 'config' | null
}

export interface BridgeLogView {
  path: string
  exists: boolean
  size: number
  mtimeMs: number | null
  /** Last lines of logs/feishu-bridge.log, newest first; capped well below Orca's 16 KiB text limit. */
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

export interface BridgeChatImage {
  messageId: string
  /** lark-cli image file key (`img_v3_...`). */
  fileKey: string
  /**
   * Plugin-relative JPEG thumbnail path (e.g. `.git/chat-images/<sha1>.jpg` for installed plugins
   * or `.orca/chat-images/<sha1>.jpg` for dev checkouts), or null when unavailable (see `note`).
   */
  src: string | null
  /** Short placeholder reason when `src` is null (下载失败 / 图片过大 / 缩略图生成失败 / 保存失败 / ...). */
  note: string | null
}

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
  /** Image thumbnails (bounded); image markers are stripped from `text`. */
  images: BridgeChatImage[]
}

export interface BridgeChatView {
  chatId: string
  /** Epoch ms of the last successful fetch, or null before the first success. */
  fetchedAt: number | null
  /** Newest first; at most 30 non-deleted messages of the owner DM with the bot. */
  messages: BridgeChatMessage[]
  /** Last fetch error (safe text, never message bodies); messages keep the last good data. */
  error: string | null
}

export interface BridgeConsumerView {
  name: string
  eventKey: string
  /** Last state written by the bridge: online / starting / offline. */
  state: string
  /** True only when state is online and the bridge heartbeat is fresh. */
  online: boolean
  pid: number | null
  startedAt: string | null
  heartbeatAt: number | null
  lastError: string | null
}

export interface BridgeSkipView {
  ts: string
  messageId: string
  chatType: string
  chatId: string
  chatName: string
  sender: string
  senderId: string
  question: string
  reason: string
  detail: string
  wouldDraft: boolean
}

export interface BridgePersonalWatchView {
  enabled: boolean
  stateFile: string
  cursorFile: string
  initialized: boolean
  watermark: string | null
  lastScanAt: string | null
  lastScanMs: number | null
  scannedChats: number
  newMessages: number
  skipped: number
  wouldDrafts: number
  draftsCreated: number
  autoSent: number
  lastError: string | null
  /** Most recent skipped watched message (why it was skipped, e.g. qa_not_relevant). */
  lastSkip: BridgeSkipView | null
}

export interface BridgeDraftView {
  id: string
  chatType: string
  chatId: string
  chatName: string
  sender: string
  question: string
  answer: string
  status: string
  source: string
  createdAt: string
  sentAt: string | null
  confidence: string
  confidenceReason: string
  evidence: string[]
  uncertain: boolean
  sensitive: boolean
  /** Source chat is external (Feishu forbids replying as the owner; manual copy only). */
  external: boolean
  autoSent: boolean
  wouldAutoSend: boolean
  dryRun: boolean
  decisionReasons: string[]
  notifyMessageId: string | null
}

export interface BridgeDraftsView {
  path: string
  exists: boolean
  total: number
  pendingCount: number
  /** Pending drafts, newest first. */
  pending: BridgeDraftView[]
  /** Most recent drafts of any status, newest first. */
  recent: BridgeDraftView[]
  error: string | null
}

export interface BridgeAutoSendStateView {
  enabled: boolean
  dryRun: boolean
  minConfidence: string
  allowedChats: string[]
  denyKeywords: string[]
  maxPerHour: number
  sentLastHour: number
  remaining: number
}

export interface BridgePersonalStateView {
  path: string
  exists: boolean
  updatedAt: string | null
  heartbeatMs: number | null
  heartbeatAgeSeconds: number | null
  stale: boolean
  error: string | null
}

export interface BridgePersonalView {
  watch: BridgePersonalWatchView
  consumers: BridgeConsumerView[]
  drafts: BridgeDraftsView
  autoSend: BridgeAutoSendStateView
  audit: BridgeLogView
  errors: BridgeLogView
  state: BridgePersonalStateView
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
  personal: BridgePersonalView
}

export interface RestartResult {
  ok: boolean
  reason: 'disabled' | 'config' | 'launchd' | 'other-process' | 'spawn-failed' | null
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
