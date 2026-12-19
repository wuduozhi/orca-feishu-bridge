// Resolve generic plugin settings: explicit settings win, otherwise auto-detect botHome,
// ownerChatId, ownerOpenId and automationId from the local bot home, topics.json,
// bridge-config.json, plugin storage and the orca/lark-cli binaries. Nothing personal is baked in.
import { promises as fs, type Stats } from 'node:fs'
import * as path from 'node:path'
import { homedir } from 'node:os'
import { runCommand } from './chat'
import type { BridgeSettingSource, BridgeSettingsResolution } from './protocol'
import { DEFAULT_SETTINGS, type BridgeSettings } from './settings'

export const DEFAULT_AUTOMATION_NAME = '飞书消息处理'
export const OWNER_OPEN_ID_CACHE_KEY = 'ownerOpenIdCache'
export const RESOLVE_ORCA_TIMEOUT_MS = 5_000
export const RESOLVE_LARK_TIMEOUT_MS = 8_000
const GENERIC_PATH_FALLBACK = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

export interface ResolutionStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface ResolveSettingsDeps {
  env?: Record<string, string | undefined>
  readFile?: (file: string) => Promise<string>
  readdir?: (dir: string) => Promise<string[]>
  stat?: (target: string) => Promise<Stats>
  run?: (command: string, args: string[], env: Record<string, string>, timeoutMs: number) => Promise<string>
  storage?: ResolutionStorage
  now?: () => number
}

export interface OwnerOpenIdCache {
  chatId: string
  ownerOpenId: string
  detectedAt: number
}

export interface ResolvedBridgeSettings {
  settings: BridgeSettings
  resolution: BridgeSettingsResolution
}

export function resolutionFromSettings(settings: BridgeSettings): BridgeSettingsResolution {
  const source = (value: string): BridgeSettingSource => (value ? 'setting' : 'missing')
  return {
    botHome: source(settings.botHome),
    ownerChatId: source(settings.ownerChatId),
    ownerOpenId: source(settings.ownerOpenId),
    automationId: source(settings.automationId),
    homeDir: settings.homeDir ? 'environment' : 'missing',
    pathEnv: settings.pathEnv ? 'environment' : 'missing',
    botHomeError: settings.botHome ? null : '未设置 botHome，且未找到唯一的桥脚本',
    ownerOpenIdError: null,
    automationIdError: null
  }
}

function systemHome(env: Record<string, string | undefined>): string {
  const fromEnv = typeof env.HOME === 'string' ? env.HOME.trim() : ''
  if (fromEnv) return fromEnv
  try {
    return homedir()
  } catch {
    return ''
  }
}

/** Current PATH plus the usual Homebrew/local bin dirs so lark-cli and orca stay reachable. */
export function resolvePathEnv(rawPath: string, envPath: string | undefined): string {
  const value = rawPath.trim()
  if (value) return value
  const parts = (envPath ?? '')
    .split(':')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return GENERIC_PATH_FALLBACK
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
    if (!parts.includes(dir)) parts.push(dir)
  }
  return parts.join(':')
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const doc = JSON.parse(text)
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function parseOwnerChatIdFromTopics(text: string): string {
  const doc = parseJsonObject(text)
  if (!doc || !Array.isArray(doc.topics)) return ''
  for (const item of doc.topics) {
    if (!item || typeof item !== 'object') continue
    const list = (item as { feishu_chat_ids?: unknown }).feishu_chat_ids
    if (!Array.isArray(list)) continue
    for (const chatId of list) {
      const value = nonEmptyString(chatId)
      if (value) return value
    }
  }
  return ''
}

/** First non-bot (`sender_type: "user"`) sender id in a lark-cli chat-messages-list response. */
export function parseOwnerOpenIdFromMessages(stdout: string): string {
  let doc: unknown
  try {
    doc = JSON.parse(stdout)
  } catch {
    return ''
  }
  const root = doc && typeof doc === 'object' ? (doc as { data?: unknown }).data : null
  const messages =
    root && typeof root === 'object' ? (root as { messages?: unknown }).messages : undefined
  if (!Array.isArray(messages)) return ''
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue
    const sender = (item as { sender?: unknown }).sender
    if (!sender || typeof sender !== 'object') continue
    const s = sender as { id?: unknown; sender_type?: unknown; type?: unknown }
    const type = (nonEmptyString(s.sender_type) || nonEmptyString(s.type)).toLowerCase()
    const id = nonEmptyString(s.id)
    if (type === 'user' && id) return id
  }
  return ''
}

export function ownerOpenIdLookupArgs(chatId: string): string[] {
  return ['im', '+chat-messages-list', '--as', 'bot', '--chat-id', chatId, '--page-size', '10', '--no-reactions']
}

/** Find the automation id by display name in `orca automations list --json` output. */
export function parseAutomationId(stdout: string, name = DEFAULT_AUTOMATION_NAME): string {
  let doc: unknown
  try {
    doc = JSON.parse(stdout)
  } catch {
    return ''
  }
  if (!doc || typeof doc !== 'object') return ''
  const root = doc as Record<string, unknown>
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : root
  const lists = [result.automations, result.items, root.automations, root.items]
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const entry = item as { id?: unknown; name?: unknown }
      if (nonEmptyString(entry.name) === name) {
        const id = nonEmptyString(entry.id)
        if (id) return id
      }
    }
  }
  return ''
}

async function readOwnerOpenIdCache(storage: ResolutionStorage | undefined): Promise<OwnerOpenIdCache | null> {
  if (!storage) return null
  try {
    const raw = await storage.get(OWNER_OPEN_ID_CACHE_KEY)
    if (!raw || typeof raw !== 'object') return null
    const doc = raw as { chatId?: unknown; ownerOpenId?: unknown; detectedAt?: unknown }
    const chatId = nonEmptyString(doc.chatId)
    const ownerOpenId = nonEmptyString(doc.ownerOpenId)
    if (!chatId || !ownerOpenId) return null
    return {
      chatId,
      ownerOpenId,
      detectedAt: typeof doc.detectedAt === 'number' && Number.isFinite(doc.detectedAt) ? doc.detectedAt : 0
    }
  } catch {
    return null
  }
}

async function writeOwnerOpenIdCache(storage: ResolutionStorage | undefined, cache: OwnerOpenIdCache): Promise<void> {
  if (!storage) return
  try {
    await storage.set(OWNER_OPEN_ID_CACHE_KEY, cache)
  } catch {
    // Cache is best-effort; detection still works without it.
  }
}

/**
 * Resolve settings. Never throws: unresolved values stay empty and are explained in `resolution`
 * so the panel can ask for botHome instead of crashing.
 */
export async function resolveSettings(
  raw: BridgeSettings,
  deps: ResolveSettingsDeps = {}
): Promise<ResolvedBridgeSettings> {
  const env = deps.env ?? process.env
  const readFile = deps.readFile ?? ((file: string) => fs.readFile(file, 'utf8'))
  const readdir = deps.readdir ?? ((dir: string) => fs.readdir(dir))
  const stat = deps.stat ?? ((target: string) => fs.stat(target))
  const run = deps.run ?? runCommand
  const now = deps.now ?? (() => Date.now())

  const systemHomeDir = systemHome(env)
  const homeDir = raw.homeDir || systemHomeDir
  const homeDirSource: BridgeSettingSource = raw.homeDir ? 'setting' : homeDir ? 'environment' : 'missing'
  const pathEnv = resolvePathEnv(raw.pathEnv, env.PATH)
  const pathEnvSource: BridgeSettingSource = raw.pathEnv
    ? 'setting'
    : pathEnv
      ? 'environment'
      : 'missing'
  const commandEnv: Record<string, string> = { PATH: pathEnv, HOME: homeDir }

  // 1. botHome: unique ~/.orca/bots/*/scripts/feishu_bridge.py
  let botHome = raw.botHome
  let botHomeSource: BridgeSettingSource = botHome ? 'setting' : 'missing'
  let botHomeError: string | null = null
  if (!botHome) {
    let names: string[] = []
    if (homeDir) {
      const botsDir = path.join(homeDir, '.orca', 'bots')
      try {
        names = (await readdir(botsDir)).filter((name) => !name.startsWith('.')).sort()
      } catch {
        names = []
      }
      const candidates: string[] = []
      for (const name of names) {
        const dir = path.join(botsDir, name)
        const script = path.join(dir, 'scripts', 'feishu_bridge.py')
        try {
          const info = await stat(script)
          if (info.isFile()) candidates.push(dir)
        } catch {
          // Not a bot home.
        }
      }
      if (candidates.length === 1) {
        botHome = candidates[0]
        botHomeSource = 'detected'
      } else if (candidates.length > 1) {
        botHomeSource = 'ambiguous'
        const labels = candidates.map((dir) => path.basename(dir)).join('、')
        botHomeError = `在 ~/.orca/bots 下找到多个桥脚本（${labels}），请在 Settings 中明确填写 botHome。`
      } else {
        botHomeError =
          '未设置 botHome，且未在 ~/.orca/bots/*/scripts/feishu_bridge.py 找到桥脚本；请在 Settings 中填写 botHome。'
      }
    } else {
      botHomeError = '无法确定 HOME，请在 Settings 中填写 botHome。'
    }
  }
  if (botHome && !botHomeError) botHomeError = null

  // 2. bridge-config.json (optional local file inside the bot home)
  let bridgeConfig: Record<string, unknown> | null = null
  if (botHome) {
    try {
      const text = await readFile(path.join(botHome, 'feishu', 'bridge-config.json'))
      bridgeConfig = parseJsonObject(text)
    } catch {
      bridgeConfig = null
    }
  }

  // 3. ownerChatId: setting -> topics.json feishu_chat_ids -> bridge-config.json
  let ownerChatId = raw.ownerChatId
  let ownerChatIdSource: BridgeSettingSource = ownerChatId ? 'setting' : 'missing'
  if (!ownerChatId && botHome) {
    try {
      const topicsText = await readFile(path.join(botHome, 'feishu', 'topics.json'))
      const fromTopics = parseOwnerChatIdFromTopics(topicsText)
      if (fromTopics) {
        ownerChatId = fromTopics
        ownerChatIdSource = 'topics'
      }
    } catch {
      // No topics.json yet.
    }
  }
  if (!ownerChatId && bridgeConfig) {
    const fromConfig = nonEmptyString(bridgeConfig.ownerChatId)
    if (fromConfig) {
      ownerChatId = fromConfig
      ownerChatIdSource = 'bridge-config'
    }
  }

  // 4. ownerOpenId: setting -> bridge-config -> plugin storage cache -> lark-cli detection
  let ownerOpenId = raw.ownerOpenId
  let ownerOpenIdSource: BridgeSettingSource = ownerOpenId ? 'setting' : 'missing'
  let ownerOpenIdError: string | null = null
  if (!ownerOpenId && bridgeConfig) {
    const fromConfig = nonEmptyString(bridgeConfig.ownerOpenId)
    if (fromConfig) {
      ownerOpenId = fromConfig
      ownerOpenIdSource = 'bridge-config'
    }
  }
  if (!ownerOpenId && ownerChatId) {
    const cached = await readOwnerOpenIdCache(deps.storage)
    if (cached && cached.chatId === ownerChatId) {
      ownerOpenId = cached.ownerOpenId
      ownerOpenIdSource = 'cache'
    } else {
      try {
        const stdout = await run('lark-cli', ownerOpenIdLookupArgs(ownerChatId), commandEnv, RESOLVE_LARK_TIMEOUT_MS)
        const detected = parseOwnerOpenIdFromMessages(stdout)
        if (detected) {
          ownerOpenId = detected
          ownerOpenIdSource = 'lark-cli'
          await writeOwnerOpenIdCache(deps.storage, {
            chatId: ownerChatId,
            ownerOpenId: detected,
            detectedAt: now()
          })
        } else {
          ownerOpenIdError = '无法从最近消息中识别主人 open_id；可在 Settings 中填写 ownerOpenId。'
        }
      } catch {
        ownerOpenIdError = '自动检测 ownerOpenId 失败（lark-cli 不可用或超时）；可在 Settings 中填写 ownerOpenId。'
      }
    }
  } else if (!ownerOpenId) {
    ownerOpenIdError = '缺少 ownerChatId，无法自动检测 ownerOpenId；可在 Settings 中填写。'
  }

  // 5. automationId: setting -> orca automations list by name
  let automationId = raw.automationId
  let automationIdSource: BridgeSettingSource = automationId ? 'setting' : 'missing'
  let automationIdError: string | null = null
  if (!automationId) {
    const command = raw.orcaCliCommand || DEFAULT_SETTINGS.orcaCliCommand
    try {
      const stdout = await run(command, ['automations', 'list', '--json'], commandEnv, RESOLVE_ORCA_TIMEOUT_MS)
      const detected = parseAutomationId(stdout)
      if (detected) {
        automationId = detected
        automationIdSource = 'detected'
      } else {
        automationIdError = `未找到名为「${DEFAULT_AUTOMATION_NAME}」的 Orca 自动化；可在 Settings 中填写 automationId。`
      }
    } catch {
      automationIdError = '自动检测 automationId 失败（orca CLI 不可用）；可在 Settings 中填写 automationId。'
    }
  }

  const settings: BridgeSettings = {
    ...raw,
    botHome,
    ownerChatId,
    ownerOpenId,
    automationId,
    homeDir,
    pathEnv
  }
  const resolution: BridgeSettingsResolution = {
    botHome: botHomeSource,
    ownerChatId: ownerChatIdSource,
    ownerOpenId: ownerOpenIdSource,
    automationId: automationIdSource,
    homeDir: homeDirSource,
    pathEnv: pathEnvSource,
    botHomeError,
    ownerOpenIdError,
    automationIdError
  }
  return { settings, resolution }
}
