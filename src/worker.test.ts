import { promises as fs, mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chatImageFileName, setChatImageLocationForTest } from './chat'
import type { BridgeSnapshot, RestartResult } from './protocol'
import * as main from './worker'

// Keep every worker test away from the plugin folder's chat-images directory.
const TEST_CHAT_IMAGES_DIR = mkdtempSync(path.join(os.tmpdir(), 'orca-feishu-worker-images-'))
setChatImageLocationForTest({ dir: TEST_CHAT_IMAGES_DIR, relDir: '.git/chat-images' })
process.on('exit', () => {
  try {
    rmSync(TEST_CHAT_IMAGES_DIR, { recursive: true, force: true })
  } catch {
    // best effort
  }
})

const CAPS = ['settings:own', 'storage:own'] as const
const COMMANDS = ['feishu-bridge.restart', 'feishu-bridge.show-status'] as const
const SLEEP_SCRIPT = 'import time\ntime.sleep(60)\n'
const NO_LARK_PATH = '/tmp/orca-feishu-worker-no-bin'
const NO_LARK_HOME = '/tmp/orca-feishu-worker-no-home'

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function isAlive(pid: number): boolean {
  const kill = process.kill as unknown as (pid: number, signal?: number) => boolean
  try {
    kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function makeBotHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-worker-'))
  await fs.mkdir(path.join(dir, 'logs'), { recursive: true })
  await fs.mkdir(path.join(dir, 'feishu'), { recursive: true })
  const nowSec = Date.now() / 1000
  await fs.writeFile(
    path.join(dir, 'logs', 'feishu-bridge.log'),
    [
      '2026-12-19 20:00:00 bridge starting',
      '2026-12-19 20:00:01 consumer started pid=111',
      '2026-12-19 20:05:00 queued om_abc'
    ].join('\n') + '\n',
    'utf8'
  )
  await fs.writeFile(
    path.join(dir, 'logs', 'feishu-bridge-sweep.json'),
    JSON.stringify({ last_check: nowSec - 4 }),
    'utf8'
  )
  await fs.writeFile(
    path.join(dir, 'feishu', 'topics.json'),
    JSON.stringify({
      version: 1,
      updated_at: '2026-12-19T21:14:03',
      topics: [
        { slug: 'alpha', name: '主题 Alpha', archived: false, last_active: '2026-12-19T09:00:00' },
        { slug: 'beta', name: '主题 Beta', archived: false, last_active: '2026-12-18T09:00:00' },
        { slug: 'old', name: '旧主题', archived: true, last_active: '2026-12-10T09:00:00' }
      ]
    }),
    'utf8'
  )
  return dir
}

test('explicit manageBridge=false reports a disabled snapshot and refuses restart without spawning', async () => {
  const botHome = await makeBotHome()
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome,
      manageBridge: false,
      launchdLabel: 'com.example.orca-feishu-test-none',
      sweepSeconds: 20,
      automationId: 'auto-test',
      ownerChatId: 'oc_test',
      ownerOpenId: 'ou_test',
      pathEnv: NO_LARK_PATH,
      homeDir: NO_LARK_HOME
    },
    storage: { stats: { restarts: 2, lastExit: { code: 1, signal: null, at: 1000 } } }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    const snapshot = await worker.request('bridge.status')
    assert.equal(snapshot.settings.botHome, botHome)
    assert.equal(snapshot.settings.manageBridge, false)
    assert.equal(snapshot.settings.scriptPath, path.join(botHome, 'scripts', 'feishu_bridge.py'))
    assert.equal(snapshot.runtime.state, 'disabled')
    assert.equal(snapshot.runtime.pid, null)
    assert.equal(snapshot.runtime.restarts, 2)
    assert.equal(snapshot.runtime.lastExit?.code, 1)
    assert.equal(snapshot.launchd.label, 'com.example.orca-feishu-test-none')
    assert.equal(snapshot.launchd.loaded, false)
    assert.equal(snapshot.launchd.error, null)
    assert.equal(snapshot.externalPid, null)
    assert.equal(snapshot.log.exists, true)
    assert.ok(snapshot.log.tail.includes('queued om_abc'))
    assert.ok(snapshot.log.tail.startsWith('2026-12-19 20:05:00 queued om_abc'))
    assert.equal(snapshot.sweep.exists, true)
    assert.equal(snapshot.sweep.stale, false)
    assert.ok((snapshot.sweep.ageSeconds ?? 99) < 30)
    assert.equal(snapshot.topics.total, 3)
    assert.equal(snapshot.topics.active, 2)
    assert.equal(snapshot.topics.archived, 1)
    assert.equal(snapshot.topics.recent[0].slug, 'alpha')

    const barCalls = host.calls
      .filter((call) => call.method === 'statusBar.update')
      .map((call) => call.params as { id: string; text: string; tone: string; tooltip: string })
    assert.ok(barCalls.length >= 1)
    const lastBar = barCalls[barCalls.length - 1]
    assert.equal(lastBar.id, 'bridge-status')
    assert.equal(lastBar.text, '飞书: 离线')
    assert.equal(lastBar.tone, 'neutral')

    const statusText = await worker.command('feishu-bridge.show-status')
    assert.equal(typeof statusText, 'string')
    assert.ok((statusText as string).includes('飞书桥'))
    assert.ok((statusText as string).includes(botHome))
    assert.ok((statusText as string).includes('主题: 3 个（活跃 2 / 归档 1）'))
    assert.ok((statusText as string).includes('离线'))

    const refused = await worker.request('bridge.restart')
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'disabled')
    assert.ok(refused.message.includes('manageBridge'))
    assert.equal(refused.snapshot.settings.botHome, botHome)
    assert.equal(refused.snapshot.runtime.state, 'disabled')

    const commandResult = await worker.command('feishu-bridge.restart')
    assert.equal(typeof commandResult, 'string')
    assert.ok((commandResult as string).includes('manageBridge'))

    // No launchd bridge and no child were started by the worker.
    assert.equal(refused.snapshot.runtime.pid, null)
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('missing manageBridge setting defaults to managed and starts a harmless bridge script', async () => {
  const botHome = await makeBotHome()
  await fs.mkdir(path.join(botHome, 'scripts'), { recursive: true })
  await fs.writeFile(path.join(botHome, 'scripts', 'feishu_bridge.py'), SLEEP_SCRIPT, 'utf8')
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome,
      launchdLabel: 'com.example.orca-feishu-test-none',
      automationId: 'auto-test',
      ownerChatId: 'oc_test',
      ownerOpenId: 'ou_test',
      pathEnv: NO_LARK_PATH,
      homeDir: NO_LARK_HOME
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  let pid: number | null = null
  try {
    await waitFor(async () => {
      const snapshot: BridgeSnapshot = await worker.request('bridge.status')
      return snapshot.runtime.state === 'running' && snapshot.runtime.pid !== null
    })
    const snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.settings.manageBridge, true)
    assert.equal(snapshot.runtime.state, 'running')
    assert.ok((snapshot.runtime.pid ?? 0) > 0)
    pid = snapshot.runtime.pid
    assert.equal(snapshot.runtime.restarts, 0)
    assert.equal(snapshot.runtime.lastExit, null)
    assert.equal(snapshot.settings.debounceSeconds, 5)
    assert.equal(snapshot.settings.sweepSeconds, 20)
    assert.equal(snapshot.settings.automationId, 'auto-test')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    if (pid !== null) await waitFor(() => !isAlive(pid as number))
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('reports missing files gracefully', async () => {
  const botHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-empty-'))
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome,
      manageBridge: false,
      launchdLabel: 'com.example.orca-feishu-test-none',
      automationId: 'auto-test',
      ownerChatId: 'oc_test',
      ownerOpenId: 'ou_test',
      pathEnv: NO_LARK_PATH,
      homeDir: NO_LARK_HOME
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    const snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.log.exists, false)
    assert.equal(snapshot.log.tail, '')
    assert.equal(snapshot.log.error, null)
    assert.equal(snapshot.sweep.exists, false)
    assert.equal(snapshot.topics.exists, false)
    assert.equal(snapshot.topics.total, 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('fetches chat history via lark-cli, keeps old data on failure and supports manual refresh', async () => {
  const botHome = await makeBotHome()
  const binDir = path.join(botHome, 'bin')
  const homeDir = path.join(botHome, 'home')
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(homeDir, { recursive: true })
  const responseFile = path.join(botHome, 'response.json')
  const argsFile = path.join(botHome, 'args.txt')
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > '${argsFile}'`,
    `/bin/cat '${responseFile}'`
  ].join('\n')
  await fs.writeFile(path.join(binDir, 'lark-cli'), script, 'utf8')
  await fs.chmod(path.join(binDir, 'lark-cli'), 0o755)
  const body = '这是不应出现在日志里的消息正文'
  await fs.writeFile(
    responseFile,
    JSON.stringify({
      ok: true,
      data: {
        messages: [
          {
            message_id: 'om_1',
            create_time: '2026-12-19 21:20',
            content: '第一条消息',
            msg_type: 'text',
            deleted: false,
            sender: { name: '主人', sender_type: 'user' }
          },
          {
            message_id: 'om_2',
            create_time: '2026-12-19 21:21',
            content: body,
            msg_type: 'post',
            deleted: false,
            parent_id: 'om_1',
            sender: { name: '测试机器人', sender_type: 'app' }
          },
          {
            message_id: 'om_3',
            create_time: '2026-12-19 21:22',
            content: '已删除',
            msg_type: 'text',
            deleted: true,
            sender: { sender_type: 'user' }
          }
        ]
      }
    }),
    'utf8'
  )
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome,
      manageBridge: false,
      launchdLabel: 'com.example.orca-feishu-test-none',
      ownerChatId: 'oc_worker_chat',
      ownerOpenId: 'ou_worker',
      automationId: 'auto-test',
      pathEnv: binDir,
      homeDir
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    await waitFor(async () => {
      const snapshot: BridgeSnapshot = await worker.request('bridge.status')
      return snapshot.chat.fetchedAt !== null
    })
    let snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.chat.chatId, 'oc_worker_chat')
    assert.equal(snapshot.chat.error, null)
    assert.deepEqual(
      snapshot.chat.messages.map((m) => m.messageId),
      ['om_2', 'om_1']
    )
    assert.equal(snapshot.chat.messages[0].sender, 'bot')
    assert.equal(snapshot.chat.messages[0].kind, 'post')
    assert.equal(snapshot.chat.messages[0].text, body)
    assert.equal(snapshot.chat.messages[0].isReply, true)
    assert.equal(snapshot.chat.messages[1].sender, 'owner')
    const args = (await fs.readFile(argsFile, 'utf8')).trim().split('\n')
    assert.ok(args.includes('--chat-id'))
    assert.ok(args.includes('oc_worker_chat'))
    assert.ok(args.includes('--no-reactions'))

    // Logs never contain message bodies, only safe chat errors.
    assert.ok(!worker.logs.join('\n').includes(body))
    assert.ok(!worker.logs.join('\n').includes('第一条消息'))

    // Manual refresh through bridge.status picks up new data.
    await fs.writeFile(
      responseFile,
      JSON.stringify({
        ok: true,
        data: {
          messages: [
            {
              message_id: 'om_2',
              create_time: '2026-12-19 21:21',
              content: body,
              msg_type: 'post',
              deleted: false,
              sender: { sender_type: 'app' }
            },
            {
              message_id: 'om_4',
              create_time: '2026-12-19 21:23',
              content: '刷新后的新消息',
              msg_type: 'text',
              deleted: false,
              sender: { sender_type: 'user' }
            }
          ]
        }
      }),
      'utf8'
    )
    snapshot = await worker.request('bridge.status', { refreshChat: true })
    assert.equal(snapshot.chat.error, null)
    assert.deepEqual(
      snapshot.chat.messages.map((m) => m.messageId),
      ['om_4', 'om_2']
    )

    // A failing lark-cli keeps the previous messages and reports a safe error.
    await fs.writeFile(responseFile, 'not json', 'utf8')
    const failed = await worker.request('bridge.status', { refreshChat: true })
    assert.equal(failed.chat.error, 'lark-cli 返回不是合法 JSON')
    assert.deepEqual(
      failed.chat.messages.map((m) => m.messageId),
      ['om_4', 'om_2']
    )
    assert.ok(failed.chat.fetchedAt !== null)
    const logText = worker.logs.join('\n')
    assert.ok(logText.includes('chat refresh failed: lark-cli 返回不是合法 JSON'))
    assert.ok(!logText.includes(body))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('auto-detects settings from bot home, topics, bridge-config and orca automation list', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-detect-'))
  const homeDir = path.join(root, 'home')
  const botHome = path.join(homeDir, '.orca', 'bots', 'demo')
  const binDir = path.join(root, 'bin')
  await fs.mkdir(path.join(botHome, 'scripts'), { recursive: true })
  await fs.mkdir(path.join(botHome, 'feishu'), { recursive: true })
  await fs.mkdir(path.join(botHome, 'logs'), { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.writeFile(path.join(botHome, 'scripts', 'feishu_bridge.py'), 'import time\ntime.sleep(60)\n', 'utf8')
  await fs.writeFile(
    path.join(botHome, 'feishu', 'topics.json'),
    JSON.stringify({ version: 1, topics: [{ slug: 'demo', feishu_chat_ids: ['oc_auto_chat'] }] }),
    'utf8'
  )
  await fs.writeFile(
    path.join(botHome, 'feishu', 'bridge-config.json'),
    JSON.stringify({ ownerOpenId: 'ou_auto_owner' }),
    'utf8'
  )
  const orcaScript = [
    '#!/bin/sh',
    'if [ "$1" = "automations" ]; then',
    `  printf '%s' '{"ok":true,"result":{"automations":[{"id":"auto-detected-id","name":"飞书消息处理"}]}}'`,
    '  exit 0',
    'fi',
    'exit 1'
  ].join('\n')
  await fs.writeFile(path.join(binDir, 'orca'), orcaScript, 'utf8')
  await fs.chmod(path.join(binDir, 'orca'), 0o755)
  const host = mockHost({
    capabilities: [...CAPS],
    settings: { manageBridge: false, homeDir, pathEnv: binDir }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    const snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.settings.botHome, botHome)
    assert.equal(snapshot.settings.ownerChatId, 'oc_auto_chat')
    assert.equal(snapshot.settings.ownerOpenId, 'ou_auto_owner')
    assert.equal(snapshot.settings.automationId, 'auto-detected-id')
    assert.equal(snapshot.settings.scriptPath, path.join(botHome, 'scripts', 'feishu_bridge.py'))
    assert.equal(snapshot.settings.resolution.botHome, 'detected')
    assert.equal(snapshot.settings.resolution.ownerChatId, 'topics')
    assert.equal(snapshot.settings.resolution.ownerOpenId, 'bridge-config')
    assert.equal(snapshot.settings.resolution.automationId, 'detected')
    assert.equal(snapshot.settings.resolution.homeDir, 'setting')
    assert.equal(snapshot.settings.resolution.pathEnv, 'setting')
    assert.equal(snapshot.runtime.state, 'disabled')
    assert.ok(worker.logs.some((line) => line.includes('settings resolved') && line.includes(botHome)))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('shows an unconfigured state instead of spawning when botHome cannot be detected', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-nobot-'))
  const homeDir = path.join(root, 'home')
  const binDir = path.join(root, 'bin')
  await fs.mkdir(homeDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      manageBridge: true,
      homeDir,
      pathEnv: binDir,
      automationId: 'auto-test',
      ownerChatId: 'oc_test',
      ownerOpenId: 'ou_test'
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    await waitFor(async () => {
      const snapshot: BridgeSnapshot = await worker.request('bridge.status')
      return snapshot.runtime.state === 'blocked'
    })
    const snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.runtime.blockedReason, 'config')
    assert.equal(snapshot.settings.botHome, '')
    assert.equal(snapshot.settings.scriptPath, '')
    assert.equal(snapshot.settings.resolution.botHome, 'missing')
    assert.ok(snapshot.settings.resolution.botHomeError?.includes('botHome'))
    assert.equal(snapshot.log.exists, false)
    const refused: RestartResult = await worker.request('bridge.restart')
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'config')
    const statusText = await worker.command('feishu-bridge.show-status')
    assert.ok((statusText as string).includes('未配置'))
    const barCalls = host.calls
      .filter((call) => call.method === 'statusBar.update')
      .map((call) => call.params as { text: string; tone: string })
    const lastBar = barCalls[barCalls.length - 1]
    assert.equal(lastBar.text, '飞书: 未配置')
    assert.equal(lastBar.tone, 'warning')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('downloads and thumbnails chat images, caches them and keeps fallbacks on failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-'))
  const botHome = await makeBotHome()
  const binDir = path.join(root, 'bin')
  const homeDir = path.join(root, 'home')
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(homeDir, { recursive: true })
  const pngFile = path.join(root, 'tiny.png')
  await fs.writeFile(
    pngFile,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
      'base64'
    )
  )
  const responseFile = path.join(root, 'response.json')
  const argsFile = path.join(root, 'args.txt')
  const downloadArgsFile = path.join(root, 'download-args.txt')
  const downloadCountFile = path.join(root, 'download-count.txt')
  const script = [
    '#!/bin/sh',
    'case " $* " in',
    '  *" +messages-resources-download "*)',
    `    printf '%s\\n' "$@" >> '${downloadArgsFile}'`,
    `    printf 'x\\n' >> '${downloadCountFile}'`,
    '    key=""',
    '    out=""',
    '    prev=""',
    '    for a in "$@"; do',
    '      if [ "$prev" = "--file-key" ]; then key="$a"; fi',
    '      if [ "$prev" = "--output" ]; then out="$a"; fi',
    '      prev="$a"',
    '    done',
    '    case "$key" in *bad*) exit 1 ;; esac',
    `    /bin/cp '${pngFile}' "$out" || exit 1`,
    `    printf '%s' '{"ok":true,"data":{}}'`,
    '    exit 0',
    '    ;;',
    'esac',
    `printf '%s\\n' "$@" > '${argsFile}'`,
    `/bin/cat '${responseFile}'`
  ].join('\n')
  await fs.writeFile(path.join(binDir, 'lark-cli'), script, 'utf8')
  await fs.chmod(path.join(binDir, 'lark-cli'), 0o755)
  await fs.writeFile(
    responseFile,
    JSON.stringify({
      ok: true,
      data: {
        messages: [
          {
            message_id: 'om_bad',
            create_time: '2026-12-19 21:21',
            content: '[Image: img_v3_0218h_bad_key_123456]',
            msg_type: 'image',
            deleted: false,
            sender: { name: '测试机器人', sender_type: 'app' }
          },
          {
            message_id: 'om_post',
            create_time: '2026-12-19 21:20',
            content: '![Image](img_v3_0218h_good_key_123456)\n这个图片展示不了也',
            msg_type: 'post',
            deleted: false,
            sender: { name: '主人', sender_type: 'user' }
          }
        ]
      }
    }),
    'utf8'
  )
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome,
      manageBridge: false,
      launchdLabel: 'com.example.orca-feishu-test-none',
      ownerChatId: 'oc_image_chat',
      ownerOpenId: 'ou_worker',
      automationId: 'auto-test',
      pathEnv: binDir,
      homeDir
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  try {
    await waitFor(async () => {
      const snapshot: BridgeSnapshot = await worker.request('bridge.status')
      return snapshot.chat.fetchedAt !== null && snapshot.chat.messages.some((m) => m.messageId === 'om_post')
    })
    const snapshot: BridgeSnapshot = await worker.request('bridge.status')
    assert.equal(snapshot.chat.error, null)
    const post = snapshot.chat.messages.find((m) => m.messageId === 'om_post')
    const bad = snapshot.chat.messages.find((m) => m.messageId === 'om_bad')
    assert.ok(post && bad)
    assert.equal(post.text, '这个图片展示不了也')
    assert.equal(post.images.length, 1)
    assert.equal(post.images[0].fileKey, 'img_v3_0218h_good_key_123456')
    const imageName = chatImageFileName('om_post', 'img_v3_0218h_good_key_123456')
    assert.equal(post.images[0].src, `.git/chat-images/${imageName}`)
    assert.equal(post.images[0].note, null)
    const imageBytes = await fs.readFile(path.join(TEST_CHAT_IMAGES_DIR, imageName))
    assert.equal(imageBytes[0], 0xff)
    assert.equal(imageBytes[1], 0xd8)
    assert.equal(bad.text, '')
    assert.equal(bad.images.length, 1)
    assert.equal(bad.images[0].src, null)
    assert.equal(bad.images[0].note, '下载失败')

    const downloadArgs = (await fs.readFile(downloadArgsFile, 'utf8')).trim().split('\n')
    assert.ok(downloadArgs.includes('--message-id'))
    assert.ok(downloadArgs.includes('om_post'))
    assert.ok(downloadArgs.includes('img_v3_0218h_good_key_123456'))
    assert.ok(downloadArgs.includes('--type'))
    assert.ok(downloadArgs.some((arg) => arg.startsWith('/tmp/orca-feishu-chat-')))
    const downloadsAfterFirst = (await fs.readFile(downloadCountFile, 'utf8')).trim().split('\n').length

    // Second refresh reuses the in-memory cache; no new lark-cli download calls.
    await worker.request('bridge.status', { refreshChat: true })
    const downloadsAfterSecond = (await fs.readFile(downloadCountFile, 'utf8')).trim().split('\n').length
    assert.equal(downloadsAfterSecond, downloadsAfterFirst)
    const logs = worker.logs.join('\n')
    assert.ok(!logs.includes('data:image'))
    assert.ok(!logs.includes('这个图片展示不了也'))
    assert.ok(!logs.includes(imageName))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(botHome, { recursive: true, force: true })
  }
})

test('deactivate is idempotent', async () => {
  const host = mockHost({
    capabilities: [...CAPS],
    settings: {
      botHome: '/tmp/orca-feishu-nonexistent',
      manageBridge: false,
      launchdLabel: 'com.example.orca-feishu-test-none',
      automationId: 'auto-test',
      ownerChatId: 'oc_test',
      ownerOpenId: 'ou_test',
      pathEnv: NO_LARK_PATH,
      homeDir: NO_LARK_HOME
    }
  })
  const worker = await mountWorker(main, { host, commands: [...COMMANDS] })
  await worker.deactivate()
  await main.deactivate()
  const result: RestartResult = await (async () => {
    try {
      return await worker.request('bridge.restart')
    } catch {
      return { ok: false, reason: 'disabled', message: 'deactivated', snapshot: {} as BridgeSnapshot }
    }
  })()
  assert.equal(result.ok, false)
})
