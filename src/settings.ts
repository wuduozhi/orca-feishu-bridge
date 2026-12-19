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
  pathEnv: ''
}

export const PYTHON_COMMAND = '/usr/bin/python3'

export function scriptPathFor(botHome: string): string {
  return botHome ? path.join(botHome, 'scripts', 'feishu_bridge.py') : ''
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
export function normalizeSettings(raw: Record<string, unknown> | null | undefined): BridgeSettings {
  const r = raw ?? {}
  const str = (key: keyof BridgeSettings, fallback: string): string => {
    const value = r[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  }
  const num = (key: keyof BridgeSettings, fallback: number): number => {
    const value = r[key]
    const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
  }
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
    pathEnv: str('pathEnv', DEFAULT_SETTINGS.pathEnv)
  }
}

/**
 * Environment for the child process: the FEISHU_* / HOME / PATH keys the bridge reads, nothing
 * inherited from the Orca worker's own environment.
 */
export function buildChildEnv(settings: BridgeSettings): Record<string, string> {
  return {
    FEISHU_AUTOMATION_ID: settings.automationId,
    FEISHU_DEBOUNCE_SECONDS: String(settings.debounceSeconds),
    FEISHU_OWNER_CHAT_ID: settings.ownerChatId,
    FEISHU_OWNER_OPEN_ID: settings.ownerOpenId,
    FEISHU_SWEEP_SECONDS: String(settings.sweepSeconds),
    HOME: settings.homeDir,
    ORCA_CLI_COMMAND: settings.orcaCliCommand,
    PATH: settings.pathEnv
  }
}
