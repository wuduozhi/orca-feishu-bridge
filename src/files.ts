import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'
import type {
  BridgeAutoSendStateView,
  BridgeConsumerView,
  BridgeDraftView,
  BridgeDraftsView,
  BridgeLogView,
  BridgePersonalStateView,
  BridgePersonalView,
  BridgePersonalWatchView,
  BridgeSweepView,
  BridgeTopicsView
} from './protocol'
import type { BridgeSettings } from './settings'

/** Keep the tail comfortably under Orca's 16 KiB per-text render limit. */
export const LOG_TAIL_MAX_BYTES = 8000
export const LOG_TAIL_MAX_LINES = 60
const TOPIC_LIMIT = 6
const RECENT_DRAFT_LIMIT = 12
const HEARTBEAT_STALE_MS = 60_000
const ERROR_LINE = /error|failed|失败|错误|异常|timeout|crash/i

export interface BotFilePaths {
  log: string
  sweep: string
  topics: string
  outLog: string
  errLog: string
  stateDir: string
  personalState: string
  cursor: string
  drafts: string
  audit: string
}

function expandHome(value: string): string {
  const raw = value.trim()
  if (!raw) return ''
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homedir(), raw.slice(2))
  return path.resolve(raw)
}

export function botFilePaths(settings: BridgeSettings): BotFilePaths {
  if (!settings.botHome) {
    return {
      log: '',
      sweep: '',
      topics: '',
      outLog: '',
      errLog: '',
      stateDir: '',
      personalState: '',
      cursor: '',
      drafts: '',
      audit: ''
    }
  }
  const stateDir = settings.stateDir
    ? expandHome(settings.stateDir)
    : path.join(settings.botHome, 'logs')
  const drafts = settings.draftStore
    ? expandHome(settings.draftStore)
    : path.join(settings.botHome, 'qa', 'drafts.json')
  return {
    log: path.join(settings.botHome, 'logs', 'feishu-bridge.log'),
    sweep: path.join(settings.botHome, 'logs', 'feishu-bridge-sweep.json'),
    topics: path.join(settings.botHome, 'feishu', 'topics.json'),
    outLog: path.join(settings.botHome, 'logs', 'feishu-bridge.out.log'),
    errLog: path.join(settings.botHome, 'logs', 'feishu-bridge.err.log'),
    stateDir,
    personalState: path.join(stateDir, 'feishu-personal-state.json'),
    cursor: path.join(stateDir, 'feishu-personal-watch.json'),
    drafts,
    audit: path.join(path.dirname(drafts), 'audit.jsonl')
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function isMissing(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT')
}

export async function readLogTail(
  filePath: string,
  maxBytes = LOG_TAIL_MAX_BYTES,
  maxLines = LOG_TAIL_MAX_LINES
): Promise<BridgeLogView> {
  const missing: BridgeLogView = {
    path: filePath,
    exists: false,
    size: 0,
    mtimeMs: null,
    tail: '',
    error: null
  }
  if (!filePath) return missing
  try {
    const st = await fs.stat(filePath)
    if (!st.isFile()) return missing
    const size = st.size
    const start = Math.max(0, size - maxBytes)
    let text = ''
    if (size > 0) {
      const handle = await fs.open(filePath, 'r')
      try {
        const length = Math.min(maxBytes, size - start)
        const buffer = Buffer.allocUnsafe(length)
        const { bytesRead } = await handle.read(buffer, 0, length, start)
        text = buffer.subarray(0, bytesRead).toString('utf8')
      } finally {
        await handle.close()
      }
      if (start > 0) {
        const firstNewline = text.indexOf('\n')
        if (firstNewline >= 0 && firstNewline < text.length - 1) {
          text = text.slice(firstNewline + 1)
        }
      }
    }
    const lines = text.split(/\r?\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return {
      path: filePath,
      exists: true,
      size,
      mtimeMs: st.mtimeMs,
      // Newest line first, matching the panel's log section (header summary unchanged).
      tail: lines.slice(-maxLines).reverse().join('\n'),
      error: null
    }
  } catch (err) {
    if (isMissing(err)) return missing
    return { ...missing, error: errorMessage(err) }
  }
}

export function sweepStaleThresholdSeconds(expectedSeconds: number): number {
  return Math.max(expectedSeconds * 3, 60)
}

export async function readSweepState(
  filePath: string,
  expectedSeconds: number,
  now: number
): Promise<BridgeSweepView> {
  const base: BridgeSweepView = {
    path: filePath,
    exists: false,
    lastCheckMs: null,
    ageSeconds: null,
    stale: false,
    expectedSeconds,
    error: null
  }
  if (!filePath) return base
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    let doc: unknown
    try {
      doc = JSON.parse(raw)
    } catch {
      return { ...base, exists: true, error: 'sweep 状态文件不是合法 JSON' }
    }
    const lastCheck = doc && typeof doc === 'object' ? (doc as { last_check?: unknown }).last_check : undefined
    if (typeof lastCheck !== 'number' || !Number.isFinite(lastCheck)) {
      return { ...base, exists: true, error: 'last_check 缺失或无效' }
    }
    const lastCheckMs = lastCheck * 1000
    const ageSeconds = Math.max(0, (now - lastCheckMs) / 1000)
    const stale = expectedSeconds > 0 && ageSeconds > sweepStaleThresholdSeconds(expectedSeconds)
    return { ...base, exists: true, lastCheckMs, ageSeconds, stale }
  } catch (err) {
    if (isMissing(err)) return base
    return { ...base, error: errorMessage(err) }
  }
}

export async function readTopics(filePath: string): Promise<BridgeTopicsView> {
  const base: BridgeTopicsView = {
    path: filePath,
    exists: false,
    total: 0,
    active: 0,
    archived: 0,
    updatedAt: null,
    recent: [],
    error: null
  }
  if (!filePath) return base
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    let doc: unknown
    try {
      doc = JSON.parse(raw)
    } catch {
      return { ...base, exists: true, error: 'topics.json 不是合法 JSON' }
    }
    if (!doc || typeof doc !== 'object' || !Array.isArray((doc as { topics?: unknown }).topics)) {
      return { ...base, exists: true, error: 'topics 字段缺失' }
    }
    const theDoc = doc as { topics: unknown[]; updated_at?: unknown }
    const topics = theDoc.topics.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')
    )
    const activeTopics = topics.filter((t) => t.archived !== true)
    const archived = topics.length - activeTopics.length
    const recent = [...activeTopics]
      .sort((a, b) => String(b.last_active ?? '').localeCompare(String(a.last_active ?? '')))
      .slice(0, TOPIC_LIMIT)
      .map((t) => ({
        slug: typeof t.slug === 'string' ? t.slug : '',
        name: typeof t.name === 'string' && t.name ? t.name : typeof t.slug === 'string' ? t.slug : '(未命名)',
        lastActive: typeof t.last_active === 'string' ? t.last_active : null
      }))
    return {
      ...base,
      exists: true,
      total: topics.length,
      active: activeTopics.length,
      archived,
      updatedAt: typeof theDoc.updated_at === 'string' ? theDoc.updated_at : null,
      recent
    }
  } catch (err) {
    if (isMissing(err)) return base
    return { ...base, error: errorMessage(err) }
  }
}

export async function readErrorLog(
  filePath: string,
  maxLines = 30,
  maxBytes = LOG_TAIL_MAX_BYTES
): Promise<BridgeLogView> {
  const missing: BridgeLogView = {
    path: filePath,
    exists: false,
    size: 0,
    mtimeMs: null,
    tail: '',
    error: null
  }
  if (!filePath) return missing
  try {
    const st = await fs.stat(filePath)
    if (!st.isFile()) return missing
    const readBytes = Math.min(st.size, 128 * 1024)
    const start = st.size - readBytes
    let text = ''
    if (readBytes > 0) {
      const handle = await fs.open(filePath, 'r')
      try {
        const buffer = Buffer.allocUnsafe(readBytes)
        const { bytesRead } = await handle.read(buffer, 0, readBytes, start)
        text = buffer.subarray(0, bytesRead).toString('utf8')
      } finally {
        await handle.close()
      }
      if (start > 0) {
        const newline = text.indexOf('\n')
        if (newline >= 0) text = text.slice(newline + 1)
      }
    }
    const matched = text
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '' && ERROR_LINE.test(line))
      .slice(-maxLines)
      .reverse()
    let tail = matched.join('\n')
    if (tail.length > maxBytes) tail = tail.slice(0, maxBytes)
    return {
      path: filePath,
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      tail,
      error: null
    }
  } catch (err) {
    if (isMissing(err)) return missing
    return { ...missing, error: errorMessage(err) }
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function normalizeDraftView(raw: unknown): BridgeDraftView {
  const doc = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    id: asString(doc.id),
    chatType: asString(doc.chat_type),
    chatId: asString(doc.chat_id),
    chatName: asString(doc.chat_name),
    sender: asString(doc.sender),
    question: asString(doc.question),
    answer: asString(doc.answer),
    status: asString(doc.status) || 'pending',
    source: asString(doc.source),
    createdAt: asString(doc.created_at),
    sentAt: typeof doc.sent_at === 'string' && doc.sent_at ? doc.sent_at : null,
    confidence: asString(doc.confidence) || 'low',
    confidenceReason: asString(doc.confidence_reason),
    evidence: asStringArray(doc.evidence),
    uncertain: asBoolean(doc.uncertain),
    sensitive: asBoolean(doc.sensitive),
    external: asBoolean(doc.external),
    autoSent: asBoolean(doc.auto_sent),
    wouldAutoSend: asBoolean(doc.would_auto_send),
    dryRun: asBoolean(doc.auto_send_dry_run),
    decisionReasons: asStringArray(doc.decision_reasons),
    notifyMessageId: typeof doc.notify_message_id === 'string' && doc.notify_message_id ? doc.notify_message_id : null
  }
}

export async function readDrafts(
  filePath: string,
  now: number
): Promise<{ view: BridgeDraftsView; drafts: BridgeDraftView[] }> {
  const base: BridgeDraftsView = {
    path: filePath,
    exists: false,
    total: 0,
    pendingCount: 0,
    pending: [],
    recent: [],
    error: null
  }
  if (!filePath) return { view: base, drafts: [] }
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    let doc: unknown
    try {
      doc = JSON.parse(raw)
    } catch {
      return { view: { ...base, exists: true, error: 'drafts.json 不是合法 JSON' }, drafts: [] }
    }
    const list = doc && typeof doc === 'object' ? (doc as { drafts?: unknown }).drafts : undefined
    if (!Array.isArray(list)) {
      return { view: { ...base, exists: true, error: 'drafts 字段缺失' }, drafts: [] }
    }
    const drafts = list
      .map(normalizeDraftView)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const pending = drafts.filter((d) => d.status === 'pending')
    return {
      view: {
        ...base,
        exists: true,
        total: drafts.length,
        pendingCount: pending.length,
        pending: pending.slice(0, RECENT_DRAFT_LIMIT),
        recent: drafts.slice(0, RECENT_DRAFT_LIMIT)
      },
      drafts
    }
  } catch (err) {
    if (isMissing(err)) return { view: base, drafts: [] }
    return { view: { ...base, error: errorMessage(err) }, drafts: [] }
  }
}

function countSentLastHour(drafts: BridgeDraftView[], now: number): number {
  let count = 0
  for (const draft of drafts) {
    if (!draft.autoSent || draft.status !== 'sent' || !draft.sentAt) continue
    const ts = Date.parse(draft.sentAt)
    if (Number.isFinite(ts) && now - ts <= 3_600_000) count += 1
  }
  return count
}

function splitComma(value: string): string[] {
  return value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export async function readPersonal(settings: BridgeSettings, now: number): Promise<BridgePersonalView> {
  const paths = botFilePaths(settings)
  const [stateResult, draftsResult, audit, errors] = await Promise.all([
    (async (): Promise<{ doc: Record<string, unknown>; exists: boolean; error: string | null }> => {
      if (!paths.personalState) return { doc: {}, exists: false, error: null }
      try {
        const raw = await fs.readFile(paths.personalState, 'utf8')
        try {
          const doc = JSON.parse(raw)
          if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
            return { doc: {}, exists: true, error: '个人监听状态文件不是对象' }
          }
          return { doc: doc as Record<string, unknown>, exists: true, error: null }
        } catch {
          return { doc: {}, exists: true, error: '个人监听状态文件不是合法 JSON' }
        }
      } catch (err) {
        if (isMissing(err)) return { doc: {}, exists: false, error: null }
        return { doc: {}, exists: false, error: errorMessage(err) }
      }
    })(),
    readDrafts(paths.drafts, now),
    readLogTail(paths.audit, LOG_TAIL_MAX_BYTES, 20),
    readErrorLog(paths.log)
  ])

  const doc = stateResult.doc
  const heartbeatMs = asNumber(doc.heartbeatAt)
  const heartbeatAgeSeconds =
    heartbeatMs !== null ? Math.max(0, Math.round((now - heartbeatMs) / 1000)) : null
  const stale = heartbeatMs !== null && now - heartbeatMs > HEARTBEAT_STALE_MS
  const stateView: BridgePersonalStateView = {
    path: paths.personalState,
    exists: stateResult.exists,
    updatedAt: asString(doc.updatedAt) || null,
    heartbeatMs,
    heartbeatAgeSeconds,
    stale,
    error: stateResult.error
  }

  const watchRaw =
    doc.personalWatch && typeof doc.personalWatch === 'object'
      ? (doc.personalWatch as Record<string, unknown>)
      : {}
  const lastSkipRaw =
    watchRaw.lastSkip && typeof watchRaw.lastSkip === 'object'
      ? (watchRaw.lastSkip as Record<string, unknown>)
      : null
  const watch: BridgePersonalWatchView = {
    enabled: asBoolean(watchRaw.enabled, settings.personalWatchEnabled),
    stateFile: asString(watchRaw.stateFile) || paths.cursor,
    cursorFile: paths.cursor,
    initialized: asBoolean(watchRaw.initialized, false),
    watermark: asString(watchRaw.watermark) || null,
    lastScanAt: asString(watchRaw.lastScanAt) || null,
    lastScanMs: asNumber(watchRaw.lastScanMs),
    scannedChats: asNumber(watchRaw.scannedChats) ?? 0,
    newMessages: asNumber(watchRaw.newMessages) ?? 0,
    skipped: asNumber(watchRaw.skipped) ?? 0,
    wouldDrafts: asNumber(watchRaw.wouldDrafts) ?? 0,
    draftsCreated: asNumber(watchRaw.draftsCreated) ?? 0,
    autoSent: asNumber(watchRaw.autoSent) ?? 0,
    lastError: asString(watchRaw.lastError) || null,
    lastSkip: lastSkipRaw
      ? {
          ts: asString(lastSkipRaw.ts),
          messageId: asString(lastSkipRaw.message_id),
          chatType: asString(lastSkipRaw.chat_type),
          chatId: asString(lastSkipRaw.chat_id),
          chatName: asString(lastSkipRaw.chat_name),
          sender: asString(lastSkipRaw.sender),
          senderId: asString(lastSkipRaw.sender_id),
          question: asString(lastSkipRaw.question),
          reason: asString(lastSkipRaw.reason),
          detail: asString(lastSkipRaw.detail),
          wouldDraft: asBoolean(lastSkipRaw.would_draft)
        }
      : null
  }

  const consumersRaw =
    doc.consumers && typeof doc.consumers === 'object'
      ? (doc.consumers as Record<string, unknown>)
      : {}
  const defaultEventKeys: Record<string, string> = {
    receive: 'im.message.receive_v1',
    reaction: 'im.message.reaction.created_v1'
  }
  const consumers: BridgeConsumerView[] = ['receive', 'reaction'].map((name) => {
    const raw =
      consumersRaw[name] && typeof consumersRaw[name] === 'object'
        ? (consumersRaw[name] as Record<string, unknown>)
        : {}
    const state = asString(raw.state) || 'offline'
    const consumerHeartbeat = asNumber(raw.heartbeatAt)
    const consumerStale =
      consumerHeartbeat !== null && now - consumerHeartbeat > HEARTBEAT_STALE_MS
    return {
      name,
      eventKey: asString(raw.eventKey) || defaultEventKeys[name] || '',
      state,
      online: state === 'online' && !stale && !consumerStale,
      pid: asNumber(raw.pid),
      startedAt: asString(raw.startedAt) || null,
      heartbeatAt: consumerHeartbeat,
      lastError: asString(raw.lastError) || null
    }
  })

  const autoRaw =
    doc.autoSend && typeof doc.autoSend === 'object'
      ? (doc.autoSend as Record<string, unknown>)
      : {}
  const sentLastHour = countSentLastHour(draftsResult.drafts, now)
  const effectiveEnabled = asBoolean(autoRaw.enabled, settings.autoSendEnabled)
  const effectiveMaxPerHour =
    asNumber(autoRaw.maxPerHour) ?? settings.autoSendMaxPerHour
  const autoSend: BridgeAutoSendStateView = {
    enabled: effectiveEnabled,
    dryRun: asBoolean(autoRaw.dryRun, settings.autoSendDryRun),
    minConfidence:
      asString(autoRaw.minConfidence) || settings.autoSendMinConfidence || 'high',
    allowedChats: Array.isArray(autoRaw.allowedChats)
      ? asStringArray(autoRaw.allowedChats)
      : splitComma(settings.autoSendAllowedChats),
    denyKeywords: Array.isArray(autoRaw.denyKeywords)
      ? asStringArray(autoRaw.denyKeywords)
      : splitComma(settings.autoSendDenyKeywords),
    maxPerHour: effectiveMaxPerHour,
    sentLastHour,
    remaining: effectiveEnabled ? Math.max(0, effectiveMaxPerHour - sentLastHour) : 0
  }

  return {
    watch,
    consumers,
    drafts: draftsResult.view,
    autoSend,
    audit,
    errors,
    state: stateView
  }
}

export async function readBotFiles(
  settings: BridgeSettings,
  now: number
): Promise<Pick<BridgeFilesSnapshot, 'log' | 'sweep' | 'topics' | 'personal'>> {
  if (!settings.botHome) {
    return {
      log: { path: '', exists: false, size: 0, mtimeMs: null, tail: '', error: null },
      sweep: {
        path: '',
        exists: false,
        lastCheckMs: null,
        ageSeconds: null,
        stale: false,
        expectedSeconds: settings.sweepSeconds,
        error: null
      },
      topics: {
        path: '',
        exists: false,
        total: 0,
        active: 0,
        archived: 0,
        updatedAt: null,
        recent: [],
        error: null
      },
      personal: await readPersonal(settings, now)
    }
  }
  const paths = botFilePaths(settings)
  const [log, sweep, topics, personal] = await Promise.all([
    readLogTail(paths.log),
    readSweepState(paths.sweep, settings.sweepSeconds, now),
    readTopics(paths.topics),
    readPersonal(settings, now)
  ])
  return { log, sweep, topics, personal }
}

export interface BridgeFilesSnapshot {
  log: BridgeLogView
  sweep: BridgeSweepView
  topics: BridgeTopicsView
  personal: BridgePersonalView
}

/** Cheap mtime/size signature used by the worker to notice log, sweep or topics changes. */
export async function readFileSignature(settings: BridgeSettings): Promise<string> {
  if (!settings.botHome) return 'missing|missing|missing'
  const paths = botFilePaths(settings)
  const parts = await Promise.all(
    [paths.log, paths.sweep, paths.topics, paths.personalState, paths.cursor, paths.drafts, paths.audit].map(
      async (file) => {
        try {
          const st = await fs.stat(file)
          return `${st.mtimeMs}:${st.size}`
        } catch {
          return 'missing'
        }
      }
    )
  )
  return parts.join('|')
}
