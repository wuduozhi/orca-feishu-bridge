import * as path from 'node:path'

/** Settings the worker reads with `settings.get`, with safe defaults when a host omits them. */
export interface BridgeSettings {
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
}

/** Defaults mirror the current launchd plist and bot home on this machine. */
export const DEFAULT_SETTINGS: BridgeSettings = {
  botHome: '/Users/wdz/.orca/bots/github',
  // Installing the plugin means "manage the bridge unless something else already does":
  // the supervisor still refuses to spawn while launchd or another bridge process is present.
  manageBridge: true,
  launchdLabel: 'com.xiaozhi.feishu-bridge',
  automationId: 'bfddeffe-45c8-4107-97ab-09f6b9ebf351',
  ownerChatId: 'oc_cfd5693fa6af5ee498bc1c1fc73a7674',
  debounceSeconds: 5,
  sweepSeconds: 20,
  orcaCliCommand: '/usr/local/bin/orca',
  homeDir: '/Users/wdz',
  pathEnv: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
}

export const PYTHON_COMMAND = '/usr/bin/python3'

export function scriptPathFor(botHome: string): string {
  return path.join(botHome, 'scripts', 'feishu_bridge.py')
}

/** Same argv as the launchd plist: `/usr/bin/python3 -I <botHome>/scripts/feishu_bridge.py`. */
export function childArgs(botHome: string): string[] {
  return ['-I', scriptPathFor(botHome)]
}

/**
 * Normalize whatever `settings.get()` returned. Missing or mistyped values fall back to the
 * defaults: `manageBridge` is true unless the person explicitly set the boolean to false.
 */
export function normalizeSettings(raw: Record<string, unknown> | null | undefined): BridgeSettings {
  const r = raw ?? {}
  const str = (key: keyof BridgeSettings, fallback: string): string => {
    const value = r[key]
    return typeof value === 'string' && value.trim() !== '' ? value : fallback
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
    debounceSeconds: num('debounceSeconds', DEFAULT_SETTINGS.debounceSeconds),
    sweepSeconds: num('sweepSeconds', DEFAULT_SETTINGS.sweepSeconds),
    orcaCliCommand: str('orcaCliCommand', DEFAULT_SETTINGS.orcaCliCommand),
    homeDir: str('homeDir', DEFAULT_SETTINGS.homeDir),
    pathEnv: str('pathEnv', DEFAULT_SETTINGS.pathEnv)
  }
}

/**
 * Environment for the child process: exactly the keys the launchd plist sets, nothing
 * inherited from the Orca worker's own environment.
 */
export function buildChildEnv(settings: BridgeSettings): Record<string, string> {
  return {
    FEISHU_AUTOMATION_ID: settings.automationId,
    FEISHU_DEBOUNCE_SECONDS: String(settings.debounceSeconds),
    FEISHU_OWNER_CHAT_ID: settings.ownerChatId,
    FEISHU_SWEEP_SECONDS: String(settings.sweepSeconds),
    HOME: settings.homeDir,
    ORCA_CLI_COMMAND: settings.orcaCliCommand,
    PATH: settings.pathEnv
  }
}
