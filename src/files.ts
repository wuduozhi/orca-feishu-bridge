import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { BridgeLogView, BridgeSweepView, BridgeTopicsView } from './protocol'
import type { BridgeSettings } from './settings'

/** Keep the tail comfortably under Orca's 16 KiB per-text render limit. */
export const LOG_TAIL_MAX_BYTES = 8000
export const LOG_TAIL_MAX_LINES = 60
const TOPIC_LIMIT = 6

export interface BotFilePaths {
  log: string
  sweep: string
  topics: string
  outLog: string
  errLog: string
}

export function botFilePaths(settings: BridgeSettings): BotFilePaths {
  if (!settings.botHome) return { log: '', sweep: '', topics: '', outLog: '', errLog: '' }
  return {
    log: path.join(settings.botHome, 'logs', 'feishu-bridge.log'),
    sweep: path.join(settings.botHome, 'logs', 'feishu-bridge-sweep.json'),
    topics: path.join(settings.botHome, 'feishu', 'topics.json'),
    outLog: path.join(settings.botHome, 'logs', 'feishu-bridge.out.log'),
    errLog: path.join(settings.botHome, 'logs', 'feishu-bridge.err.log')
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

export async function readBotFiles(
  settings: BridgeSettings,
  now: number
): Promise<Pick<BridgeFilesSnapshot, 'log' | 'sweep' | 'topics'>> {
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
      }
    }
  }
  const paths = botFilePaths(settings)
  const [log, sweep, topics] = await Promise.all([
    readLogTail(paths.log),
    readSweepState(paths.sweep, settings.sweepSeconds, now),
    readTopics(paths.topics)
  ])
  return { log, sweep, topics }
}

export interface BridgeFilesSnapshot {
  log: BridgeLogView
  sweep: BridgeSweepView
  topics: BridgeTopicsView
}

/** Cheap mtime/size signature used by the worker to notice log, sweep or topics changes. */
export async function readFileSignature(settings: BridgeSettings): Promise<string> {
  if (!settings.botHome) return 'missing|missing|missing'
  const paths = botFilePaths(settings)
  const parts = await Promise.all(
    [paths.log, paths.sweep, paths.topics].map(async (file) => {
      try {
        const st = await fs.stat(file)
        return `${st.mtimeMs}:${st.size}`
      } catch {
        return 'missing'
      }
    })
  )
  return parts.join('|')
}
