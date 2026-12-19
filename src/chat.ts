// Read-only chat history for the owner's Feishu DM with the bot. The worker shells out to the
// same `lark-cli` binary the Python bridge uses; the panel itself never makes network calls.
// Error messages are deliberately generic so message bodies or credentials never reach logs.
import { execFile } from 'node:child_process'
import type { BridgeChatKind, BridgeChatMessage, BridgeChatView } from './protocol'
import type { BridgeSettings } from './settings'

export const CHAT_MAX_MESSAGES = 30
export const CHAT_TEXT_MAX_CHARS = 500
export const CHAT_MAX_SENDER_CHARS = 80
export const LARK_CLI_TIMEOUT_MS = 10_000
export const LARK_CLI_MAX_BUFFER = 2 * 1024 * 1024
/** How often the worker refreshes chat history while it is alive. */
export const CHAT_REFRESH_MS = 10_000

export type LarkCliRunner = (
  args: string[],
  env: Record<string, string>,
  timeoutMs: number
) => Promise<string>

/** Errors safe to show in the panel and log: never include stdout/stderr or message text. */
export class ChatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChatError'
  }
}

export function emptyChatView(chatId: string): BridgeChatView {
  return { chatId, fetchedAt: null, messages: [], error: null }
}

/** The exact command shape verified on this machine: bot identity, newest first, no reactions. */
export function larkCliArgs(chatId: string): string[] {
  return [
    'im',
    '+chat-messages-list',
    '--as',
    'bot',
    '--chat-id',
    chatId,
    '--order',
    'desc',
    '--page-size',
    String(CHAT_MAX_MESSAGES),
    '--no-reactions'
  ]
}

/** Only PATH and HOME, matching the bridge's environment expectations (lark-cli config lives in HOME). */
export function larkCliEnv(settings: BridgeSettings): Record<string, string> {
  return { PATH: settings.pathEnv, HOME: settings.homeDir }
}

export const runLarkCli: LarkCliRunner = (args, env, timeoutMs) => {
  return new Promise<string>((resolve, reject) => {
    try {
      execFile(
        'lark-cli',
        args,
        { env, timeout: timeoutMs, maxBuffer: LARK_CLI_MAX_BUFFER, encoding: 'utf8' },
        (error, stdout) => {
          if (error) {
            const info = error as unknown as { code?: unknown; killed?: unknown; signal?: unknown }
            if (info.code === 'ENOENT') {
              reject(new ChatError('找不到 lark-cli（检查 PATH 设置）'))
            } else if (info.killed === true || info.signal === 'SIGTERM') {
              reject(new ChatError(`lark-cli 超时（${Math.round(timeoutMs / 1000)} 秒）`))
            } else if (typeof info.code === 'number') {
              reject(new ChatError(`lark-cli 退出码 ${info.code}`))
            } else {
              reject(new ChatError('lark-cli 执行失败'))
            }
            return
          }
          resolve(typeof stdout === 'string' ? stdout : '')
        }
      )
    } catch {
      reject(new ChatError('lark-cli 执行失败'))
    }
  })
}

function stripControlChars(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return truncate(
    stripControlChars(value)
      .replace(/\s+/g, ' ')
      .trim(),
    max
  )
}

export function normalizeChatSender(sender: unknown): string {
  if (!sender || typeof sender !== 'object') return 'unknown'
  const raw = sender as { name?: unknown; sender_type?: unknown; type?: unknown }
  const type =
    typeof raw.sender_type === 'string'
      ? raw.sender_type.trim().toLowerCase()
      : typeof raw.type === 'string'
        ? raw.type.trim().toLowerCase()
        : ''
  const name = cleanLine(raw.name, CHAT_MAX_SENDER_CHARS)
  if (type === 'app' || type === 'application' || type === 'bot' || type === 'chat_bot') return 'bot'
  if (type === 'user' || type === 'human') return 'owner'
  return name || cleanLine(type, CHAT_MAX_SENDER_CHARS) || 'unknown'
}

export function normalizeChatKind(msgType: unknown): BridgeChatKind {
  const value = typeof msgType === 'string' ? msgType.trim().toLowerCase() : ''
  if (value === 'text') return 'text'
  if (value === 'post') return 'post'
  return 'other'
}

function normalizeChatText(content: unknown, msgType: unknown, kind: BridgeChatKind): string {
  const cleaned = cleanLine(content, CHAT_TEXT_MAX_CHARS)
  if (kind !== 'other') return cleaned
  // Non-text payloads (images, files, cards) often carry JSON; show a short placeholder instead.
  if (cleaned && !cleaned.startsWith('{')) return cleaned
  const label = cleanLine(msgType, 24) || 'other'
  return `[${label}]`
}

function hasReplyMarker(raw: Record<string, unknown>): boolean {
  for (const key of ['parent_id', 'root_id', 'parent_message_id', 'reply_to', 'quote']) {
    const value = raw[key]
    if (typeof value === 'string' ? value.trim() !== '' : Boolean(value)) return true
  }
  return false
}

/**
 * Normalize a lark-cli response into at most `limit` non-deleted messages, oldest first.
 * Control characters are stripped and text is truncated so the snapshot stays small.
 */
export function normalizeChatMessages(raw: unknown, limit = CHAT_MAX_MESSAGES): BridgeChatMessage[] {
  if (!Array.isArray(raw)) return []
  const max = Math.max(1, Math.floor(limit))
  const parsed: Array<{ message: BridgeChatMessage; index: number }> = []
  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const entry = item as Record<string, unknown>
    if (entry.deleted === true) return
    const kind = normalizeChatKind(entry.msg_type)
    const message: BridgeChatMessage = {
      messageId: cleanLine(entry.message_id, 120),
      time: cleanLine(entry.create_time, 40),
      sender: normalizeChatSender(entry.sender),
      kind,
      text: normalizeChatText(entry.content, entry.msg_type, kind),
      isReply: hasReplyMarker(entry)
    }
    parsed.push({ message, index })
  })
  // lark-cli is asked for newest-first; sort descending explicitly so a reordered response
  // still yields the newest N, then reverse to chronological order for chat-like rendering.
  parsed.sort((a, b) => {
    if (a.message.time !== b.message.time) return a.message.time < b.message.time ? 1 : -1
    return a.index - b.index
  })
  return parsed
    .slice(0, max)
    .reverse()
    .map((entry) => entry.message)
}

export function parseChatMessagesResponse(stdout: string, limit = CHAT_MAX_MESSAGES): BridgeChatMessage[] {
  let doc: unknown
  try {
    doc = JSON.parse(stdout)
  } catch {
    throw new ChatError('lark-cli 返回不是合法 JSON')
  }
  if (!doc || typeof doc !== 'object') throw new ChatError('lark-cli 返回格式无效')
  const root = doc as { ok?: unknown; data?: unknown }
  if (root.ok !== true) throw new ChatError('lark-cli 返回 ok=false')
  const messages =
    root.data && typeof root.data === 'object' ? (root.data as { messages?: unknown }).messages : undefined
  if (!Array.isArray(messages)) throw new ChatError('lark-cli 返回缺少消息列表')
  return normalizeChatMessages(messages, limit)
}

export interface FetchChatDeps {
  run?: LarkCliRunner
  now?: () => number
}

function safeChatError(err: unknown): string {
  if (err instanceof ChatError) return err.message
  return 'lark-cli 调用失败'
}

/**
 * Fetch one chat snapshot. Never throws: on failure the previous messages/fetchedAt are kept
 * and only `error` changes, so the panel can show stale data with an error line.
 */
export async function fetchChatView(
  settings: BridgeSettings,
  previous: BridgeChatView | null = null,
  deps: FetchChatDeps = {}
): Promise<BridgeChatView> {
  const run = deps.run ?? runLarkCli
  const now = deps.now ?? (() => Date.now())
  const chatId = settings.ownerChatId
  if (!chatId) {
    return { chatId, fetchedAt: null, messages: [], error: '未设置 ownerChatId' }
  }
  const base: BridgeChatView =
    previous && previous.chatId === chatId ? previous : { chatId, fetchedAt: null, messages: [], error: null }
  try {
    const stdout = await run(larkCliArgs(chatId), larkCliEnv(settings), LARK_CLI_TIMEOUT_MS)
    const messages = parseChatMessagesResponse(stdout)
    return { chatId, fetchedAt: now(), messages, error: null }
  } catch (err) {
    return { ...base, chatId, error: safeChatError(err) }
  }
}
