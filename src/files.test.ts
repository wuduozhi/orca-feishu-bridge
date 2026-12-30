import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  botFilePaths,
  readBotFiles,
  readErrorLog,
  readFileSignature,
  readLogTail,
  readPersonal,
  readSweepState,
  readTopics
} from './files'
import { DEFAULT_SETTINGS, type BridgeSettings } from './settings'

async function makeTempHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-files-'))
}

test('readLogTail returns the last lines and handles missing files', async () => {
  const dir = await makeTempHome()
  try {
    const file = path.join(dir, 'feishu-bridge.log')
    const missing = await readLogTail(file)
    assert.equal(missing.exists, false)
    assert.equal(missing.tail, '')
    assert.equal(missing.error, null)

    const lines = Array.from({ length: 20 }, (_, i) => `2026-12-19 10:00:${String(i).padStart(2, '0')} line ${i}`)
    await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8')
    const view = await readLogTail(file, 10000, 5)
    assert.equal(view.exists, true)
    assert.equal(view.error, null)
    assert.equal(view.size > 0, true)
    // Newest line first at the top of the section.
    assert.deepEqual(view.tail.split('\n'), lines.slice(-5).reverse())
    assert.equal(view.tail.split('\n')[0], lines[lines.length - 1])
    assert.equal(typeof view.mtimeMs, 'number')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readLogTail truncates by byte budget without breaking lines', async () => {
  const dir = await makeTempHome()
  try {
    const file = path.join(dir, 'log')
    const lines = Array.from({ length: 50 }, (_, i) => `entry-${i}-${'x'.repeat(40)}`)
    await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8')
    const view = await readLogTail(file, 200, 100)
    const got = view.tail.split('\n')
    assert.equal(got[0], lines[lines.length - 1])
    assert.ok(got.every((line) => lines.includes(line)), 'no partial first line')
    assert.ok(view.tail.length < 300)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readSweepState parses last_check, age and staleness', async () => {
  const dir = await makeTempHome()
  try {
    const file = path.join(dir, 'feishu-bridge-sweep.json')
    const now = 1_800_000_000_000
    const missing = await readSweepState(file, 20, now)
    assert.equal(missing.exists, false)
    assert.equal(missing.stale, false)
    assert.equal(missing.ageSeconds, null)

    await fs.writeFile(file, JSON.stringify({ last_check: now / 1000 - 5 }), 'utf8')
    const fresh = await readSweepState(file, 20, now)
    assert.equal(fresh.exists, true)
    assert.equal(fresh.lastCheckMs, now - 5000)
    assert.equal(Math.round(fresh.ageSeconds ?? -1), 5)
    assert.equal(fresh.stale, false)

    await fs.writeFile(file, JSON.stringify({ last_check: now / 1000 - 120 }), 'utf8')
    const stale = await readSweepState(file, 20, now)
    assert.equal(stale.stale, true)

    // Sweep disabled (FEISHU_SWEEP_SECONDS=0): old last_check is not flagged stale.
    const disabled = await readSweepState(file, 0, now)
    assert.equal(disabled.stale, false)

    await fs.writeFile(file, '{not json', 'utf8')
    const broken = await readSweepState(file, 20, now)
    assert.equal(broken.exists, true)
    assert.ok(broken.error)

    await fs.writeFile(file, JSON.stringify({}), 'utf8')
    const noField = await readSweepState(file, 20, now)
    assert.equal(noField.exists, true)
    assert.ok(noField.error)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readTopics counts active and archived topics and lists recent ones', async () => {
  const dir = await makeTempHome()
  try {
    const file = path.join(dir, 'topics.json')
    const missing = await readTopics(file)
    assert.equal(missing.exists, false)
    assert.equal(missing.total, 0)
    assert.deepEqual(missing.recent, [])

    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        updated_at: '2026-12-19T21:14:03',
        topics: [
          { slug: 'old', name: '旧主题', archived: true, last_active: '2026-12-10T13:18:37' },
          { slug: 'b', name: '主题 B', archived: false, last_active: '2026-12-18T10:00:00' },
          { slug: 'a', name: '主题 A', archived: false, last_active: '2026-12-19T09:00:00' },
          { slug: 'c', archived: false, last_active: '2026-12-17T09:00:00' }
        ]
      }),
      'utf8'
    )
    const view = await readTopics(file)
    assert.equal(view.exists, true)
    assert.equal(view.error, null)
    assert.equal(view.total, 4)
    assert.equal(view.active, 3)
    assert.equal(view.archived, 1)
    assert.equal(view.updatedAt, '2026-12-19T21:14:03')
    assert.deepEqual(
      view.recent.map((t) => t.slug),
      ['a', 'b', 'c']
    )
    assert.equal(view.recent[0].name, '主题 A')
    assert.equal(view.recent[2].name, 'c')

    await fs.writeFile(file, '{"version":1}', 'utf8')
    const noTopics = await readTopics(file)
    assert.equal(noTopics.exists, true)
    assert.ok(noTopics.error)

    await fs.writeFile(file, 'broken', 'utf8')
    const broken = await readTopics(file)
    assert.equal(broken.exists, true)
    assert.ok(broken.error)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readBotFiles and readFileSignature use botHome paths', async () => {
  const dir = await makeTempHome()
  try {
    const settings: BridgeSettings = { ...DEFAULT_SETTINGS, botHome: dir, sweepSeconds: 20 }
    const paths = botFilePaths(settings)
    assert.equal(paths.log, path.join(dir, 'logs', 'feishu-bridge.log'))
    assert.equal(paths.sweep, path.join(dir, 'logs', 'feishu-bridge-sweep.json'))
    assert.equal(paths.topics, path.join(dir, 'feishu', 'topics.json'))
    await fs.mkdir(path.join(dir, 'logs'), { recursive: true })
    await fs.mkdir(path.join(dir, 'feishu'), { recursive: true })
    const now = Date.now()
    await fs.writeFile(paths.log, 'hello\nworld\n', 'utf8')
    await fs.writeFile(paths.sweep, JSON.stringify({ last_check: now / 1000 }), 'utf8')
    await fs.writeFile(paths.topics, JSON.stringify({ topics: [] }), 'utf8')

    const files = await readBotFiles(settings, now)
    assert.equal(files.log.tail, 'world\nhello')
    assert.equal(files.sweep.exists, true)
    assert.equal(files.topics.exists, true)

    const sig1 = await readFileSignature(settings)
    await fs.appendFile(paths.log, 'again\n', 'utf8')
    const sig2 = await readFileSignature(settings)
    assert.notEqual(sig1, sig2)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('readPersonal reads state, consumers, drafts, audit and error log tail', async () => {
  const dir = await makeTempHome()
  try {
    const settings: BridgeSettings = {
      ...DEFAULT_SETTINGS,
      botHome: dir,
      personalWatchEnabled: true,
      autoSendEnabled: true,
      autoSendDryRun: true,
      autoSendAllowedChats: 'oc_a,oc_b',
      autoSendDenyKeywords: '敏感'
    }
    const paths = botFilePaths(settings)
    assert.equal(paths.personalState, path.join(dir, 'logs', 'feishu-personal-state.json'))
    assert.equal(paths.drafts, path.join(dir, 'qa', 'drafts.json'))
    assert.equal(paths.audit, path.join(dir, 'qa', 'audit.jsonl'))
    await fs.mkdir(path.join(dir, 'logs'), { recursive: true })
    await fs.mkdir(path.join(dir, 'qa'), { recursive: true })
    const now = Date.parse('2026-12-30T10:00:00')
    await fs.writeFile(
      paths.personalState,
      JSON.stringify({
        updatedAt: '2026-12-30T10:00:00',
        heartbeatAt: now - 5000,
        personalWatch: {
          enabled: true,
          watermark: '2026-12-30 09:59',
          lastScanAt: '2026-12-30T10:00:00',
          lastScanMs: now - 5000,
          scannedChats: 7,
          newMessages: 1,
          skipped: 2,
          draftsCreated: 1,
          autoSent: 1,
          lastError: null
        },
        consumers: {
          receive: { state: 'online', pid: 111, eventKey: 'im.message.receive_v1', startedAt: '2026-12-30T09:00:00', heartbeatAt: now - 4000 },
          reaction: { state: 'offline', pid: null, eventKey: 'im.message.reaction.created_v1', lastError: 'rc=1' }
        },
        autoSend: {
          enabled: true, dryRun: true, minConfidence: 'high',
          allowedChats: ['oc_a'], denyKeywords: ['敏感'], maxPerHour: 2
        }
      }),
      'utf8'
    )
    await fs.writeFile(
      paths.drafts,
      JSON.stringify({
        drafts: [
          {
            id: 'a1b2', chat_type: 'p2p', chat_id: 'oc_a', chat_name: '同事', sender: '同事',
            question: '问题1？', answer: '答1', status: 'pending', created_at: '2026-12-30T09:50:00',
            confidence: 'high', evidence: ['doc.md'], uncertain: false, sensitive: false,
            external: true, auto_sent: false, would_auto_send: true, notify_message_id: 'om_n1'
          },
          {
            id: 'c3d4', chat_type: 'group', chat_id: 'oc_g', chat_name: '群', sender: '成员',
            question: '问题2？', answer: '答2', status: 'sent', created_at: '2026-12-30T09:40:00',
            sent_at: '2026-12-30T09:50:00',
            confidence: 'high', evidence: ['doc2.md'], auto_sent: true
          }
        ]
      }),
      'utf8'
    )
    await fs.writeFile(
      paths.audit,
      '{"event":"auto_sent","id":"c3d4","auto_sent":true,"confidence":"high","evidence":["doc2.md"]}\n',
      'utf8'
    )
    await fs.writeFile(
      paths.log,
      '2026-12-30 09:00:00 bridge starting\n2026-12-30 09:01:00 sweep error: timeout\n2026-12-30 09:02:00 queued om_1\n',
      'utf8'
    )

    const view = await readPersonal(settings, now)
    assert.equal(view.state.exists, true)
    assert.equal(view.state.stale, false)
    assert.equal(view.watch.enabled, true)
    assert.equal(view.watch.watermark, '2026-12-30 09:59')
    assert.equal(view.watch.scannedChats, 7)
    const receive = view.consumers.find((c) => c.name === 'receive')
    const reaction = view.consumers.find((c) => c.name === 'reaction')
    assert.ok(receive && reaction)
    assert.equal(receive.online, true)
    assert.equal(receive.pid, 111)
    assert.equal(reaction.online, false)
    assert.equal(reaction.lastError, 'rc=1')
    assert.equal(view.drafts.pendingCount, 1)
    assert.equal(view.drafts.total, 2)
    assert.equal(view.drafts.pending[0].id, 'a1b2')
    assert.equal(view.drafts.pending[0].external, true)
    assert.equal(view.drafts.recent[0].status, 'pending')
    assert.equal(view.drafts.recent[1].autoSent, true)
    assert.equal(view.autoSend.enabled, true)
    assert.equal(view.autoSend.dryRun, true)
    assert.deepEqual(view.autoSend.allowedChats, ['oc_a'])
    assert.equal(view.autoSend.maxPerHour, 2)
    assert.equal(view.autoSend.sentLastHour, 1)
    assert.equal(view.autoSend.remaining, 1)
    assert.ok(view.audit.tail.includes('auto_sent'))
    assert.ok(view.errors.tail.includes('sweep error'))
    assert.ok(!view.errors.tail.includes('queued om_1'))

    // Heartbeat older than 60s marks state stale and consumers offline.
    await fs.writeFile(
      paths.personalState,
      JSON.stringify({
        heartbeatAt: now - 120_000,
        consumers: { receive: { state: 'online', pid: 111 } }
      }),
      'utf8'
    )
    const stale = await readPersonal(settings, now)
    assert.equal(stale.state.stale, true)
    assert.equal(stale.consumers.find((c) => c.name === 'receive')?.online, false)

    const errorTail = await readErrorLog(paths.log)
    assert.ok(errorTail.tail.includes('sweep error'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
