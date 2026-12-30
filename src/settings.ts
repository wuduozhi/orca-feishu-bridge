import * as path from 'node:path'

/** Settings the worker reads with `settings.get`, with safe defaults when a host omits them. */
export interface BridgeSettings {
  /** Bot home (contains scripts/feishu_bridge.py, logs/, feishu/). Empty = auto-detect. */
  botHome: string
  manageBridge: boolean
  /** Optional launchd service label for conflict detection; empty = skip launchd probe. */
  launchdLabel: string
  /** Orca automation id for the message sorter; empty = auto-detect by name. */
  automationId: string
  /** Owner DM chat id; empty = auto-detect from topics.json / bridge-config.json. */
  ownerChatId: string
  /** Owner open_id (bridge only accepts this sender); empty = auto-detect. */
  ownerOpenId: string
  debounceSeconds: number
  sweepSeconds: number
  orcaCliCommand: string
  /** HOME passed to child processes; empty = current user's HOME. */
  homeDir: string
  /** PATH passed to child processes; empty = current PATH plus Homebrew/local bins. */
  pathEnv: string
  /** Personal assistant: watch p2p / group @owner messages and draft replies. */
  personalWatchEnabled: boolean
  pollSeconds: number
  watchP2P: boolean
  watchGroups: boolean
  maxChats: number
  orcaQaCommand: string
  /** Optional QA prompt template text (placeholders {asker}/{source}/{question}). */
  qaPrompt: string
  /** Optional QA prompt template file path (takes precedence over a template file only). */
  qaPromptFile: string
  /** Optional domain phrase substituted into the default QA prompt template. */
  qaDomain: string
  /** Optional short example phrase substituted into the default QA prompt template. */
  qaExample: string
  /** autoSend policy (always evaluated in the bridge, never by the model). */
  autoSendEnabled: boolean
  autoSendDryRun: boolean
  autoSendMinConfidence: string
  autoSendAllowedChats: string
  autoSendDenyKeywords: string
  autoSendMaxPerHour: number
  reactionEmojis: string
  draftStore: string
  stateDir: string
  /**
   * Manifest setting keys the person explicitly changed in Settings (dotted keys).
   * New personal settings are only passed to the bridge when listed here, so
   * <botHome>/feishu/bridge-config.json can provide local defaults without being
   * shadowed by manifest defaults.
   */
  explicitKeys: string[]
}

/** Generic defaults: nothing machine- or person-specific is baked in. */
export const DEFAULT_SETTINGS: BridgeSettings = {
  botHome: '',
  // Installing the plugin means "manage the bridge unless something else already does":
  // the supervisor still refuses to spawn while launchd or another bridge process is present.
  manageBridge: true,
  launchdLabel: '',
  automationId: '',
  ownerChatId: '',
  ownerOpenId: '',
  debounceSeconds: 5,
  sweepSeconds: 20,
  orcaCliCommand: 'orca',
  homeDir: '',
  pathEnv: '',
  personalWatchEnabled: false,
  pollSeconds: 60,
  watchP2P: true,
  watchGroups: true,
  maxChats: 20,
  orcaQaCommand: '',
  qaPrompt: '',
  qaPromptFile: '',
  qaDomain: '',
  qaExample: '',
  autoSendEnabled: false,
  autoSendDryRun: false,
  autoSendMinConfidence: 'high',
  autoSendAllowedChats: '',
  autoSendDenyKeywords: '',
  autoSendMaxPerHour: 5,
  reactionEmojis: 'OK,THUMBSUP,DONE,CHECK_MARK,WHITE_HEAVY_CHECK_MARK',
  draftStore: '',
  stateDir: '',
  explicitKeys: []
}

export const PYTHON_COMMAND = '/usr/bin/python3'

/** Manifest setting key <-> BridgeSettings field mapping (new personal settings only). */
export const PERSONAL_SETTING_FIELDS: {
  field: keyof BridgeSettings
  key: string
  env: string
}[] = [
  { field: 'personalWatchEnabled', key: 'personalWatch.enabled', env: 'FEISHU_PERSONAL_WATCH_ENABLED' },
  { field: 'pollSeconds', key: 'personalWatch.pollSeconds', env: 'FEISHU_POLL_SECONDS' },
  { field: 'watchP2P', key: 'personalWatch.watchP2P', env: 'FEISHU_WATCH_P2P' },
  { field: 'watchGroups', key: 'personalWatch.watchGroups', env: 'FEISHU_WATCH_GROUPS' },
  { field: 'maxChats', key: 'personalWatch.maxChats', env: 'FEISHU_MAX_CHATS' },
  { field: 'orcaQaCommand', key: 'orcaQaCommand', env: 'FEISHU_ORCA_QA_COMMAND' },
  { field: 'qaPrompt', key: 'qaPrompt', env: 'FEISHU_QA_INSTRUCTION' },
  { field: 'qaPromptFile', key: 'qaPromptFile', env: 'FEISHU_QA_PROMPT_FILE' },
  { field: 'qaDomain', key: 'qaDomain', env: 'FEISHU_QA_DOMAIN' },
  { field: 'qaExample', key: 'qaExample', env: 'FEISHU_QA_EXAMPLE' },
  { field: 'autoSendEnabled', key: 'autoSend.enabled', env: 'FEISHU_AUTO_SEND_ENABLED' },
  { field: 'autoSendDryRun', key: 'autoSend.dryRun', env: 'FEISHU_AUTO_SEND_DRY_RUN' },
  { field: 'autoSendMinConfidence', key: 'autoSend.minConfidence', env: 'FEISHU_AUTO_SEND_MIN_CONFIDENCE' },
  { field: 'autoSendAllowedChats', key: 'autoSend.allowedChats', env: 'FEISHU_AUTO_SEND_ALLOWED_CHATS' },
  { field: 'autoSendDenyKeywords', key: 'autoSend.denyKeywords', env: 'FEISHU_AUTO_SEND_DENY_KEYWORDS' },
  { field: 'autoSendMaxPerHour', key: 'autoSend.maxPerHour', env: 'FEISHU_AUTO_SEND_MAX_PER_HOUR' },
  { field: 'reactionEmojis', key: 'reactionEmojis', env: 'FEISHU_REACTION_EMOJIS' },
  { field: 'draftStore', key: 'draftStore', env: 'FEISHU_DRAFT_STORE' },
  { field: 'stateDir', key: 'stateDir', env: 'FEISHU_STATE_DIR' }
]

export function scriptPathFor(botHome: string): string {
  return botHome ? path.join(botHome, 'scripts', 'feishu_bridge.py') : ''
}

/** Built-in QA script shipped inside the plugin folder (resolved from the plugin install root). */
export function builtinQaScriptPath(pluginRoot: string): string {
  return pluginRoot ? path.join(pluginRoot, 'bridge', 'orca_qa.py') : ''
}

/** Human-readable default command shown in snapshots/logs when no custom orcaQaCommand is set. */
export function builtinQaCommand(pluginRoot: string): string {
  const script = builtinQaScriptPath(pluginRoot)
  return script ? `python3 ${script}` : ''
}

/** Same argv as the launchd plist: `/usr/bin/python3 -I <botHome>/scripts/feishu_bridge.py`. */
export function childArgs(botHome: string): string[] {
  return ['-I', scriptPathFor(botHome)]
}

/**
 * Normalize whatever `settings.get()` returned. Missing or mistyped values fall back to the
 * defaults: `manageBridge` is true unless the person explicitly set the boolean to false;
 * strings are empty unless explicitly set (the worker resolves them with auto-detect).
 */
export function normalizeSettings(
  raw: Record<string, unknown> | null | undefined,
  explicitKeys: string[] = []
): BridgeSettings {
  const r = raw ?? {}
  const field = (key: string, camel: string): unknown =>
    r[key] !== undefined ? r[key] : r[camel]
  const str = (key: keyof BridgeSettings, fallback: string): string => {
    const value = r[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  }
  const num = (key: keyof BridgeSettings, fallback: number): number => {
    const value = r[key]
    const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
  }
  const bool = (key: string, camel: string, fallback: boolean): boolean => {
    const value = field(key, camel)
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      const low = value.trim().toLowerCase()
      if (['1', 'true', 'yes', 'on'].includes(low)) return true
      if (['0', 'false', 'no', 'off'].includes(low)) return false
    }
    return fallback
  }
  const numField = (key: string, camel: string, fallback: number): number => {
    const value = field(key, camel)
    const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
  }
  const strField = (key: string, camel: string, fallback: string): string => {
    const value = field(key, camel)
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  }
  const minConfidenceRaw = strField(
    'autoSend.minConfidence',
    'autoSendMinConfidence',
    DEFAULT_SETTINGS.autoSendMinConfidence
  ).toLowerCase()
  const minConfidence = ['high', 'medium', 'low'].includes(minConfidenceRaw)
    ? minConfidenceRaw
    : DEFAULT_SETTINGS.autoSendMinConfidence
  return {
    botHome: str('botHome', DEFAULT_SETTINGS.botHome),
    manageBridge: typeof r.manageBridge === 'boolean' ? r.manageBridge : DEFAULT_SETTINGS.manageBridge,
    launchdLabel: str('launchdLabel', DEFAULT_SETTINGS.launchdLabel),
    automationId: str('automationId', DEFAULT_SETTINGS.automationId),
    ownerChatId: str('ownerChatId', DEFAULT_SETTINGS.ownerChatId),
    ownerOpenId: str('ownerOpenId', DEFAULT_SETTINGS.ownerOpenId),
    debounceSeconds: num('debounceSeconds', DEFAULT_SETTINGS.debounceSeconds),
    sweepSeconds: num('sweepSeconds', DEFAULT_SETTINGS.sweepSeconds),
    orcaCliCommand: str('orcaCliCommand', DEFAULT_SETTINGS.orcaCliCommand),
    homeDir: str('homeDir', DEFAULT_SETTINGS.homeDir),
    pathEnv: str('pathEnv', DEFAULT_SETTINGS.pathEnv),
    personalWatchEnabled: bool(
      'personalWatch.enabled',
      'personalWatchEnabled',
      DEFAULT_SETTINGS.personalWatchEnabled
    ),
    pollSeconds: numField(
      'personalWatch.pollSeconds',
      'pollSeconds',
      DEFAULT_SETTINGS.pollSeconds
    ),
    watchP2P: bool('personalWatch.watchP2P', 'watchP2P', DEFAULT_SETTINGS.watchP2P),
    watchGroups: bool('personalWatch.watchGroups', 'watchGroups', DEFAULT_SETTINGS.watchGroups),
    maxChats: numField('personalWatch.maxChats', 'maxChats', DEFAULT_SETTINGS.maxChats),
    orcaQaCommand: strField('orcaQaCommand', 'orcaQaCommand', DEFAULT_SETTINGS.orcaQaCommand),
    qaPrompt: strField('qaPrompt', 'qaPrompt', DEFAULT_SETTINGS.qaPrompt),
    qaPromptFile: strField('qaPromptFile', 'qaPromptFile', DEFAULT_SETTINGS.qaPromptFile),
    qaDomain: strField('qaDomain', 'qaDomain', DEFAULT_SETTINGS.qaDomain),
    qaExample: strField('qaExample', 'qaExample', DEFAULT_SETTINGS.qaExample),
    autoSendEnabled: bool('autoSend.enabled', 'autoSendEnabled', DEFAULT_SETTINGS.autoSendEnabled),
    autoSendDryRun: bool('autoSend.dryRun', 'autoSendDryRun', DEFAULT_SETTINGS.autoSendDryRun),
    autoSendMinConfidence: minConfidence,
    autoSendAllowedChats: strField(
      'autoSend.allowedChats',
      'autoSendAllowedChats',
      DEFAULT_SETTINGS.autoSendAllowedChats
    ),
    autoSendDenyKeywords: strField(
      'autoSend.denyKeywords',
      'autoSendDenyKeywords',
      DEFAULT_SETTINGS.autoSendDenyKeywords
    ),
    autoSendMaxPerHour: numField(
      'autoSend.maxPerHour',
      'autoSendMaxPerHour',
      DEFAULT_SETTINGS.autoSendMaxPerHour
    ),
    reactionEmojis: strField(
      'reactionEmojis',
      'reactionEmojis',
      DEFAULT_SETTINGS.reactionEmojis
    ),
    draftStore: strField('draftStore', 'draftStore', DEFAULT_SETTINGS.draftStore),
    stateDir: strField('stateDir', 'stateDir', DEFAULT_SETTINGS.stateDir),
    explicitKeys: Array.from(new Set(explicitKeys.filter((key) => typeof key === 'string' && key)))
  }
}

function envValue(value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? '1' : '0'
  return String(value)
}

/**
 * Environment for the child process: the FEISHU_* / HOME / PATH keys the bridge reads, nothing
 * inherited from the Orca worker's own environment. New personal settings are forwarded only
 * when explicitly set in Settings, so bridge-config.json can provide local defaults.
 */
export function buildChildEnv(settings: BridgeSettings, pluginRoot = ''): Record<string, string> {
  const env: Record<string, string> = {
    FEISHU_AUTOMATION_ID: settings.automationId,
    FEISHU_DEBOUNCE_SECONDS: String(settings.debounceSeconds),
    FEISHU_OWNER_CHAT_ID: settings.ownerChatId,
    FEISHU_OWNER_OPEN_ID: settings.ownerOpenId,
    FEISHU_SWEEP_SECONDS: String(settings.sweepSeconds),
    HOME: settings.homeDir,
    ORCA_CLI_COMMAND: settings.orcaCliCommand,
    PATH: settings.pathEnv
  }
  const qaScript = builtinQaScriptPath(pluginRoot)
  if (qaScript) env.FEISHU_QA_SCRIPT = qaScript
  for (const entry of PERSONAL_SETTING_FIELDS) {
    if (!settings.explicitKeys.includes(entry.key)) continue
    env[entry.env] = envValue(settings[entry.field] as string | number | boolean)
  }
  return env
}

/** Manifest keys whose values changed between two normalized settings (used to track explicitness). */
export function changedPersonalSettingKeys(
  previous: BridgeSettings,
  next: BridgeSettings
): string[] {
  const changed: string[] = []
  for (const entry of PERSONAL_SETTING_FIELDS) {
    if (previous[entry.field] !== next[entry.field]) changed.push(entry.key)
  }
  return changed
}
