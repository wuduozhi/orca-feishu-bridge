// Read-only chat history for the owner's Feishu DM with the bot. The worker shells out to the
// same `lark-cli` binary the Python bridge uses; the panel itself never makes network calls.
// Error messages are deliberately generic so message bodies or credentials never reach logs.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BridgeChatImage, BridgeChatKind, BridgeChatMessage, BridgeChatView } from './protocol'
import type { BridgeSettings } from './settings'

export const CHAT_MAX_MESSAGES = 30
export const CHAT_TEXT_MAX_CHARS = 500
export const CHAT_MAX_SENDER_CHARS = 80
export const LARK_CLI_TIMEOUT_MS = 10_000
export const LARK_CLI_MAX_BUFFER = 2 * 1024 * 1024
/** How often the worker refreshes chat history while it is alive. */
export const CHAT_REFRESH_MS = 10_000

/** Thumbnails shown per snapshot (newest first) and per message. */
export const CHAT_MAX_IMAGES = 6
export const CHAT_MAX_IMAGES_PER_MESSAGE = 4
export const CHAT_IMAGE_MAX_EDGE = 480
/** Raw JPEG cap per thumbnail; well below Orca's 8 MiB panel image limit. */
export const CHAT_IMAGE_MAX_BYTES = 512 * 1024
export const CHAT_IMAGE_KEEP_RECENT = 30
/** Image downloads from lark-cli can take several seconds (large screenshots ~4s). */
export const CHAT_IMAGE_TIMEOUT_MS = 30_000
export const CHAT_IMAGE_SIPS_TIMEOUT_MS = 5_000
/** Failed image loads retry sooner on timeout than on other errors. */
export const CHAT_IMAGE_TIMEOUT_RETRY_MS = 15_000
export const CHAT_IMAGE_RETRY_MS = 60_000
export const CHAT_IMAGE_CACHE_MAX = 64
export const CHAT_IMAGE_CONCURRENCY = 2
/**
 * Orca hashes every file in an installed plugin folder (only a root `.git` entry is skipped) to
 * verify integrity before opening a panel or spawning the worker, so runtime thumbnails live under
 * `.git/chat-images` there. Dev checkouts get `.orca/chat-images` so their real `.git` is untouched;
 * both folders are skipped by the dev tree hash/watcher.
 */
export const CHAT_IMAGE_INSTALLED_REL_DIR = '.git/chat-images'
export const CHAT_IMAGE_DEV_REL_DIR = '.orca/chat-images'
const CHAT_IMAGE_FILE_PATTERN = /^[0-9a-f]{40}\.jpg$/
/**
 * lark-cli only writes to cwd, /tmp or ~/files. On macOS os.tmpdir() is /var/folders/... which is
 * not on that allowlist, so use /tmp directly (it is the platform temp dir on macOS and Linux).
 */
export const CHAT_IMAGE_TMP_ROOT = process.platform === 'win32' ? '' : '/tmp'
const SIPS_COMMAND = '/usr/bin/sips'

export type LarkCliRunner = (
  args: string[],
  env: Record<string, string>,
  timeoutMs: number
) => Promise<string>

export type CommandRunner = (
  command: string,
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

function commandError(command: string, error: unknown, timeoutMs: number): ChatError {
  const info = (error ?? {}) as { code?: unknown; killed?: unknown; signal?: unknown }
  const label = command.split('/').pop() || command
  if (info.code === 'ENOENT') return new ChatError(`找不到 ${label}（检查 PATH 设置）`)
  if (info.killed === true || info.signal === 'SIGTERM') {
    return new ChatError(`${label} 超时（${Math.round(timeoutMs / 1000)} 秒）`)
  }
  if (typeof info.code === 'number') return new ChatError(`${label} 退出码 ${info.code}`)
  return new ChatError(`${label} 执行失败`)
}

export const runCommand: CommandRunner = (command, args, env, timeoutMs) => {
  return new Promise<string>((resolve, reject) => {
    try {
      execFile(
        command,
        args,
        { env, timeout: timeoutMs, maxBuffer: LARK_CLI_MAX_BUFFER, encoding: 'utf8' },
        (error, stdout) => {
          if (error) {
            reject(commandError(command, error, timeoutMs))
            return
          }
          resolve(typeof stdout === 'string' ? stdout : '')
        }
      )
    } catch (err) {
      reject(commandError(command, err, timeoutMs))
    }
  })
}

export const runLarkCli: LarkCliRunner = (args, env, timeoutMs) =>
  runCommand('lark-cli', args, env, timeoutMs)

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

const IMAGE_KEY_SOURCE = 'img_[A-Za-z0-9_-]{8,}'
const MD_IMAGE_PATTERN = new RegExp(`!\\[[^\\]]*\\]\\(\\s*(${IMAGE_KEY_SOURCE})\\s*\\)`, 'g')
const BRACKET_IMAGE_PATTERN = new RegExp(`\\[\\s*Image:\\s*(${IMAGE_KEY_SOURCE})\\s*\\]`, 'gi')
const BARE_IMAGE_PATTERN = new RegExp(IMAGE_KEY_SOURCE, 'g')
const MIN_IMAGE_KEY_LENGTH = 12

function cleanImageKey(raw: string): string {
  return raw.trim().replace(/[_-]+$/, '')
}

/**
 * Image keys in a message. Markdown `![Image](img_...)` and lark-cli's `[Image: img_...]` are
 * recognized in any message; bare `img_...` keys only for image/post message types. Short
 * tokens like `img_v3_…` in ordinary prose are ignored.
 */
export function extractImageKeys(content: string, msgType: unknown): string[] {
  const keys: string[] = []
  const add = (raw: string): void => {
    const key = cleanImageKey(raw)
    if (key.length < MIN_IMAGE_KEY_LENGTH || keys.includes(key) || keys.length >= CHAT_MAX_IMAGES_PER_MESSAGE) {
      return
    }
    keys.push(key)
  }
  const text = typeof content === 'string' ? content : ''
  for (const pattern of [MD_IMAGE_PATTERN, BRACKET_IMAGE_PATTERN]) {
    const re = new RegExp(pattern.source, pattern.flags)
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) add(match[1])
  }
  const type = typeof msgType === 'string' ? msgType.trim().toLowerCase() : ''
  if (type === 'image' || type === 'post') {
    const re = new RegExp(BARE_IMAGE_PATTERN.source, 'g')
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) add(match[0])
  }
  return keys
}

function stripImageMarkers(value: string): string {
  return value
    .replace(new RegExp(MD_IMAGE_PATTERN.source, 'g'), ' ')
    .replace(new RegExp(BRACKET_IMAGE_PATTERN.source, 'gi'), ' ')
}

function normalizeChatText(content: unknown, msgType: unknown, kind: BridgeChatKind, imageKeys: string[]): string {
  if (typeof content !== 'string') return ''
  let raw = stripControlChars(content)
  if (imageKeys.length > 0) raw = stripImageMarkers(raw)
  const cleaned = truncate(
    raw
      .replace(/\s+/g, ' ')
      .trim(),
    CHAT_TEXT_MAX_CHARS
  )
  if (kind !== 'other') return cleaned
  if (imageKeys.length > 0) {
    // Image messages often carry JSON or just an `[Image: key]` marker; the thumbnail replaces it.
    if (!cleaned || /^[{\[]/.test(cleaned)) return ''
    return cleaned
  }
  // Non-text payloads (files, cards) often carry JSON; show a short placeholder instead.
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

function placeholderImage(messageId: string, fileKey: string): BridgeChatImage {
  return { messageId, fileKey, src: null, note: null }
}

/**
 * Normalize a lark-cli response into at most `limit` non-deleted messages, newest first.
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
    const content = typeof entry.content === 'string' ? entry.content : ''
    const messageId = cleanLine(entry.message_id, 120)
    const imageKeys = extractImageKeys(content, entry.msg_type)
    const message: BridgeChatMessage = {
      messageId,
      time: cleanLine(entry.create_time, 40),
      sender: normalizeChatSender(entry.sender),
      kind,
      text: normalizeChatText(content, entry.msg_type, kind, imageKeys),
      isReply: hasReplyMarker(entry),
      images: imageKeys.map((fileKey) => placeholderImage(messageId, fileKey))
    }
    parsed.push({ message, index })
  })
  // lark-cli is asked for newest-first; sort descending explicitly so a reordered response
  // still yields the newest N, then keep that order so the panel shows newest on top.
  parsed.sort((a, b) => {
    if (a.message.time !== b.message.time) return a.message.time < b.message.time ? 1 : -1
    return a.index - b.index
  })
  return parsed.slice(0, max).map((entry) => entry.message)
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

// ---------------------------------------------------------------------------
// Image thumbnails (download via lark-cli, shrink with sips, write under the plugin root, cache in memory)

export interface CachedChatImage {
  /** Plugin-relative JPEG path such as `.git/chat-images/<sha1>.jpg`, or null on failure. */
  src: string | null
  /** Raw JPEG bytes when src is present. */
  bytes: number
  note: string | null
  fetchedAt: number
}

export type ChatImageCache = Map<string, CachedChatImage>

export function createChatImageCache(): ChatImageCache {
  return new Map()
}

export function chatImageCacheKey(messageId: string, fileKey: string): string {
  return `${messageId}:${fileKey}`
}

/** How long a failed image load waits before retrying (timeouts retry sooner). */
export function chatImageRetryMs(note: string | null): number {
  return note === '下载超时' ? CHAT_IMAGE_TIMEOUT_RETRY_MS : CHAT_IMAGE_RETRY_MS
}

/** Stable, path-safe thumbnail name derived from the message id and file key. */
export function chatImageFileName(messageId: string, fileKey: string): string {
  return `${createHash('sha1').update(`${messageId}:${fileKey}`).digest('hex')}.jpg`
}

export interface ChatImageLocation {
  /** Absolute directory where thumbnails are written. */
  dir: string
  /** Plugin-relative POSIX prefix used in `src` (no trailing slash). */
  relDir: string
  /** Plugin root the directory must stay inside; absent for injected test roots. */
  root?: string
}

/** The installed plugin folder; the worker runs from `<root>/src/worker.ts` (or `<root>/src/chat.ts`). */
export function pluginRootDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

/** A real checkout has `.git` as a file (worktree/submodule) or a directory containing HEAD. */
async function hasGitMetadata(root: string): Promise<boolean> {
  const gitPath = path.join(root, '.git')
  const info = await fs.lstat(gitPath).catch(() => null)
  if (!info) return false
  if (!info.isDirectory()) return true
  const head = await fs.stat(path.join(gitPath, 'HEAD')).catch(() => null)
  return Boolean(head && head.isFile())
}

/** Installed roots keep runtime thumbnails under `.git/chat-images` because hashPluginTree skips
 *  a root `.git` entry; dev checkouts use `.orca/chat-images` so their real `.git` is untouched. */
export async function chatImageLocationForRoot(root: string): Promise<ChatImageLocation> {
  const resolved = path.resolve(root)
  if (await hasGitMetadata(resolved)) {
    return {
      dir: path.join(resolved, '.orca', 'chat-images'),
      relDir: CHAT_IMAGE_DEV_REL_DIR,
      root: resolved
    }
  }
  return {
    dir: path.join(resolved, '.git', 'chat-images'),
    relDir: CHAT_IMAGE_INSTALLED_REL_DIR,
    root: resolved
  }
}

let chatImageLocationOverride: ChatImageLocation | null = null

/** Test-only override so worker tests never write into the plugin folder. */
export function setChatImageLocationForTest(location: ChatImageLocation | null): void {
  chatImageLocationOverride = location
}

async function resolveChatImageLocation(deps: ChatImageDeps): Promise<ChatImageLocation> {
  if (deps.imagesDir) {
    return {
      dir: path.resolve(deps.imagesDir),
      relDir: deps.imagesRelDir ?? CHAT_IMAGE_INSTALLED_REL_DIR
    }
  }
  if (chatImageLocationOverride) return chatImageLocationOverride
  return chatImageLocationForRoot(pluginRootDir())
}

export function resourceDownloadArgs(messageId: string, fileKey: string, outputPath: string): string[] {
  return [
    'im',
    '+messages-resources-download',
    '--as',
    'bot',
    '--message-id',
    messageId,
    '--file-key',
    fileKey,
    '--type',
    'image',
    '--output',
    outputPath
  ]
}

export interface ChatImageDeps {
  run?: LarkCliRunner
  runSips?: CommandRunner
  tmpRoot?: string
  /** Test override: directory thumbnails are written to instead of the plugin root. */
  imagesDir?: string
  /** Test override: plugin-relative `src` prefix for `imagesDir`. */
  imagesRelDir?: string
  now?: () => number
  /** Test hook: replace the whole download+thumbnail step. */
  loadImage?: (settings: BridgeSettings, messageId: string, fileKey: string) => Promise<CachedChatImage>
}

/** Atomically writes one thumbnail inside `location.dir`, refusing anything outside it. */
export async function writeChatImageFile(
  location: ChatImageLocation,
  fileName: string,
  bytes: Uint8Array
): Promise<void> {
  if (!CHAT_IMAGE_FILE_PATTERN.test(fileName)) throw new ChatError('图片文件名无效')
  const dir = path.resolve(location.dir)
  await fs.mkdir(dir, { recursive: true })
  const dirReal = await fs.realpath(dir)
  if (location.root) {
    const rootReal = await fs.realpath(path.resolve(location.root))
    const rel = path.relative(rootReal, dirReal)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new ChatError('图片目录越界')
    }
  }
  const target = path.join(dirReal, fileName)
  if (path.dirname(target) !== dirReal) throw new ChatError('图片路径无效')
  const tmp = path.join(dirReal, `.${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await fs.writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' })
    await fs.rename(tmp, target)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

async function chatImageExists(dir: string, fileName: string): Promise<boolean> {
  const info = await fs.stat(path.join(dir, fileName)).catch(() => null)
  return Boolean(info && info.isFile())
}

/** Deletes old thumbnails, keeping `keepNames` (current snapshot) plus the newest `maxRecent`. */
export async function pruneChatImages(
  dir: string,
  keepNames: ReadonlySet<string>,
  maxRecent = CHAT_IMAGE_KEEP_RECENT
): Promise<void> {
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return
  }
  const entries: Array<{ name: string; mtimeMs: number }> = []
  for (const name of names) {
    if (keepNames.has(name) || !CHAT_IMAGE_FILE_PATTERN.test(name)) continue
    const info = await fs.stat(path.join(dir, name)).catch(() => null)
    if (!info || !info.isFile()) continue
    entries.push({ name, mtimeMs: info.mtimeMs })
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
  for (const entry of entries.slice(Math.max(0, maxRecent))) {
    await fs.rm(path.join(dir, entry.name), { force: true }).catch(() => {})
  }
}

function parseDownloadOutput(stdout: string, fallbackPath: string): string {
  let doc: unknown
  try {
    doc = JSON.parse(stdout)
  } catch {
    throw new ChatError('下载结果不是合法 JSON')
  }
  if (!doc || typeof doc !== 'object' || (doc as { ok?: unknown }).ok !== true) {
    throw new ChatError('图片下载失败')
  }
  const data = (doc as { data?: unknown }).data
  const saved = data && typeof data === 'object' ? (data as { saved_path?: unknown }).saved_path : undefined
  return typeof saved === 'string' && saved.trim() !== '' ? saved.trim() : fallbackPath
}

const THUMB_ATTEMPTS: ReadonlyArray<{ edge: number; quality: number }> = [
  { edge: CHAT_IMAGE_MAX_EDGE, quality: 60 },
  { edge: CHAT_IMAGE_MAX_EDGE, quality: 35 },
  { edge: 320, quality: 40 }
]

async function loadChatImage(
  settings: BridgeSettings,
  messageId: string,
  fileKey: string,
  location: ChatImageLocation,
  deps: ChatImageDeps
): Promise<CachedChatImage> {
  const now = deps.now ?? (() => Date.now())
  const run = deps.run ?? runLarkCli
  const runSips = deps.runSips ?? runCommand
  const tmpRoot = deps.tmpRoot ?? CHAT_IMAGE_TMP_ROOT
  const failure = (note: string): CachedChatImage => ({ src: null, bytes: 0, note, fetchedAt: now() })
  let dir = ''
  try {
    await fs.mkdir(tmpRoot, { recursive: true })
    dir = await fs.mkdtemp(path.join(tmpRoot, 'orca-feishu-chat-'))
    const outputPath = path.join(dir, 'image.bin')
    const stdout = await run(
      resourceDownloadArgs(messageId, fileKey, outputPath),
      larkCliEnv(settings),
      CHAT_IMAGE_TIMEOUT_MS
    )
    const downloadedPath = parseDownloadOutput(stdout, outputPath)
    let stats = await fs.stat(downloadedPath).catch(() => null)
    if (!stats || !stats.isFile()) stats = await fs.stat(outputPath).catch(() => null)
    if (!stats || !stats.isFile()) return failure('下载失败')
    if (process.platform !== 'darwin') return failure('缩略图不可用')
    for (const attempt of THUMB_ATTEMPTS) {
      const thumbPath = path.join(dir, `thumb-${attempt.edge}-${attempt.quality}.jpg`)
      try {
        await runSips(
          SIPS_COMMAND,
          [
            '-Z',
            String(attempt.edge),
            '-s',
            'format',
            'jpeg',
            '-s',
            'formatOptions',
            String(attempt.quality),
            '--out',
            thumbPath,
            downloadedPath
          ],
          larkCliEnv(settings),
          CHAT_IMAGE_SIPS_TIMEOUT_MS
        )
      } catch {
        return failure('缩略图生成失败')
      }
      const thumbStats = await fs.stat(thumbPath).catch(() => null)
      if (!thumbStats || !thumbStats.isFile()) return failure('缩略图生成失败')
      if (thumbStats.size > CHAT_IMAGE_MAX_BYTES) continue
      const bytes = await fs.readFile(thumbPath)
      if (bytes.byteLength > CHAT_IMAGE_MAX_BYTES) continue
      const fileName = chatImageFileName(messageId, fileKey)
      try {
        await writeChatImageFile(location, fileName, bytes)
      } catch {
        return failure('保存失败')
      }
      return { src: `${location.relDir}/${fileName}`, bytes: bytes.byteLength, note: null, fetchedAt: now() }
    }
    return failure('图片过大')
  } catch (err) {
    if (err instanceof ChatError && err.message.includes('超时')) return failure('下载超时')
    return failure('下载失败')
  } finally {
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

function evictImageCache(cache: ChatImageCache): void {
  while (cache.size > CHAT_IMAGE_CACHE_MAX) {
    let oldestKey: string | null = null
    let oldestAt = Infinity
    for (const [key, entry] of cache) {
      if (entry.fetchedAt < oldestAt) {
        oldestAt = entry.fetchedAt
        oldestKey = key
      }
    }
    if (oldestKey === null) break
    cache.delete(oldestKey)
  }
}

/**
 * Fill image placeholders with cached/new thumbnails. `messages` must be newest-first (as returned
 * by fetchChatView); the newest CHAT_MAX_IMAGES images are considered, failures keep `src: null`
 * (plus a short note) so the panel can show a `[图片：…]` fallback. Files missing from disk (e.g.
 * after a reinstall) are regenerated; old files are pruned.
 */
export async function resolveChatImages(
  settings: BridgeSettings,
  messages: BridgeChatMessage[],
  cache: ChatImageCache,
  deps: ChatImageDeps = {}
): Promise<BridgeChatMessage[]> {
  const now = deps.now ?? (() => Date.now())
  const location = await resolveChatImageLocation(deps)
  const loadImage =
    deps.loadImage ??
    ((s: BridgeSettings, messageId: string, fileKey: string) =>
      loadChatImage(s, messageId, fileKey, location, deps))

  const newestFirst: Array<{ messageId: string; fileKey: string; key: string }> = []
  for (const message of messages) {
    for (const image of message.images) {
      newestFirst.push({
        messageId: image.messageId,
        fileKey: image.fileKey,
        key: chatImageCacheKey(image.messageId, image.fileKey)
      })
    }
  }
  const considered = newestFirst.slice(0, CHAT_MAX_IMAGES)
  const consideredKeys = new Set(considered.map((ref) => ref.key))

  const stale: typeof considered = []
  for (const ref of considered) {
    const cached = cache.get(ref.key)
    if (!cached) {
      stale.push(ref)
      continue
    }
    if (cached.src !== null) {
      const fileName = chatImageFileName(ref.messageId, ref.fileKey)
      if (cached.src === `${location.relDir}/${fileName}` && (await chatImageExists(location.dir, fileName))) {
        cache.set(ref.key, { ...cached, fetchedAt: now() })
        continue
      }
      // The plugin folder was updated/reinstalled or the file was pruned: regenerate it.
      stale.push(ref)
      continue
    }
    if (now() - cached.fetchedAt >= chatImageRetryMs(cached.note)) stale.push(ref)
  }
  if (stale.length > 0) {
    const loaded = await mapWithConcurrency(stale, CHAT_IMAGE_CONCURRENCY, (ref) =>
      loadImage(settings, ref.messageId, ref.fileKey)
    )
    stale.forEach((ref, index) => {
      cache.set(ref.key, loaded[index])
    })
  }
  evictImageCache(cache)

  const selected = new Set<string>()
  for (const ref of considered) {
    const cached = cache.get(ref.key)
    if (cached && cached.src !== null) selected.add(ref.key)
  }

  const resolved = messages.map((message) => ({
    ...message,
    images: message.images.map((image) => {
      const key = chatImageCacheKey(image.messageId, image.fileKey)
      const cached = cache.get(key)
      if (selected.has(key) && cached && cached.src !== null) {
        return { ...image, src: cached.src, note: null }
      }
      if (!consideredKeys.has(key)) return { ...image, src: null, note: null }
      if (!cached) return { ...image, src: null, note: null }
      return { ...image, src: null, note: cached.note }
    })
  }))

  const keepNames = new Set<string>()
  for (const message of resolved) {
    for (const image of message.images) {
      if (image.src) keepNames.add(path.posix.basename(image.src))
    }
  }
  await pruneChatImages(location.dir, keepNames)
  return resolved
}
