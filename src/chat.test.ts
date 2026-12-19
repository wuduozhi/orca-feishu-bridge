import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  CHAT_MAX_MESSAGES,
  CHAT_TEXT_MAX_CHARS,
  ChatError,
  fetchChatView,
  larkCliArgs,
  larkCliEnv,
  normalizeChatKind,
  normalizeChatMessages,
  normalizeChatSender,
  parseChatMessagesResponse,
  runLarkCli
} from './chat'
import type { BridgeChatView } from './protocol'
import { DEFAULT_SETTINGS, type BridgeSettings } from './settings'

function settings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
  return { ...DEFAULT_SETTINGS, ...overrides }
}

test('larkCliArgs and larkCliEnv use the verified command shape and settings PATH/HOME', () => {
  const s = settings({
    ownerChatId: 'oc_test_chat',
    pathEnv: '/opt/homebrew/bin:/usr/bin',
    homeDir: '/Users/tester'
  })
  assert.deepEqual(larkCliArgs(s.ownerChatId), [
    'im',
    '+chat-messages-list',
    '--as',
    'bot',
    '--chat-id',
    'oc_test_chat',
    '--order',
    'desc',
    '--page-size',
    String(CHAT_MAX_MESSAGES),
    '--no-reactions'
  ])
  assert.deepEqual(larkCliEnv(s), { PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/tester' })
})

test('normalizes sender types, kinds and readable text', () => {
  assert.equal(normalizeChatSender({ sender_type: 'user', name: '主人' }), 'owner')
  assert.equal(normalizeChatSender({ sender_type: 'app', name: '小智的助理' }), 'bot')
  assert.equal(normalizeChatSender({ sender_type: 'bot', name: 'Bot' }), 'bot')
  assert.equal(normalizeChatSender({ sender_type: 'anonymous', name: '访客' }), '访客')
  assert.equal(normalizeChatSender(null), 'unknown')

  assert.equal(normalizeChatKind('text'), 'text')
  assert.equal(normalizeChatKind('post'), 'post')
  assert.equal(normalizeChatKind('image'), 'other')
  assert.equal(normalizeChatKind(undefined), 'other')

  const messages = normalizeChatMessages([
    {
      message_id: 'om_1',
      create_time: '2026-12-19 21:20',
      msg_type: 'text',
      deleted: false,
      content: 'a\u0000b\u0007c\n\t d',
      sender: { name: '主人', sender_type: 'user' }
    },
    {
      message_id: 'om_2',
      create_time: '2026-12-19 21:21',
      msg_type: 'post',
      deleted: false,
      content: '**回复**\n详情',
      parent_id: 'om_1',
      sender: { name: '小智的助理', sender_type: 'app' }
    },
    {
      message_id: 'om_deleted',
      create_time: '2026-12-19 21:22',
      msg_type: 'text',
      deleted: true,
      content: 'should not appear',
      sender: { sender_type: 'user' }
    },
    {
      message_id: 'om_3',
      create_time: '2026-12-19 21:23',
      msg_type: 'image',
      content: '{"image_key":"img_secret"}',
      sender: { sender_type: 'user' }
    },
    {
      message_id: 'om_4',
      create_time: '2026-12-19 21:24',
      msg_type: 'file',
      content: 'readme.txt',
      sender: { sender_type: 'user' }
    }
  ])
  assert.equal(messages.length, 4)
  assert.deepEqual(
    messages.map((m) => m.messageId),
    ['om_1', 'om_2', 'om_3', 'om_4']
  )
  assert.equal(messages[0].sender, 'owner')
  assert.equal(messages[0].kind, 'text')
  assert.equal(messages[0].text, 'abc d')
  assert.equal(messages[0].isReply, false)
  assert.equal(messages[1].sender, 'bot')
  assert.equal(messages[1].kind, 'post')
  assert.equal(messages[1].text, '**回复** 详情')
  assert.equal(messages[1].isReply, true)
  assert.equal(messages[2].text, '[image]')
  assert.equal(messages[3].text, 'readme.txt')
})

test('orders oldest first, keeps the newest N and truncates long text', () => {
  const raw: Array<Record<string, unknown>> = []
  for (let i = 0; i < 40; i += 1) {
    raw.push({
      message_id: `om_${i}`,
      // Newest first, like lark-cli --order desc.
      create_time: `2026-12-19 20:${59 - i}`,
      msg_type: 'text',
      content: `message ${i}`,
      sender: { sender_type: i % 2 === 0 ? 'user' : 'app' }
    })
  }
  const messages = normalizeChatMessages(raw)
  assert.equal(messages.length, CHAT_MAX_MESSAGES)
  // The 30 newest are om_0..om_29; oldest first means om_29 begins the list and om_0 ends it.
  assert.equal(messages[0].messageId, 'om_29')
  assert.equal(messages[messages.length - 1].messageId, 'om_0')
  assert.ok(messages[0].time < messages[messages.length - 1].time)

  const longText = '长'.repeat(CHAT_TEXT_MAX_CHARS + 100)
  const [truncated] = normalizeChatMessages([
    {
      message_id: 'om_long',
      create_time: '2026-12-19 21:00',
      msg_type: 'text',
      content: `\u0001${longText}`,
      sender: { sender_type: 'user' }
    }
  ])
  assert.equal(truncated.text.length, CHAT_TEXT_MAX_CHARS)
  assert.ok(truncated.text.endsWith('…'))
})

test('parseChatMessagesResponse rejects bad payloads with safe errors', () => {
  assert.throws(() => parseChatMessagesResponse('not json'), /合法 JSON/)
  assert.throws(() => parseChatMessagesResponse('null'), /格式无效/)
  assert.throws(() => parseChatMessagesResponse('{"ok":false,"error":"secret body"}'), /ok=false/)
  assert.throws(() => parseChatMessagesResponse('{"ok":true,"data":{}}'), /缺少消息列表/)
  const parsed = parseChatMessagesResponse(
    JSON.stringify({
      ok: true,
      data: {
        messages: [
          {
            message_id: 'om_1',
            create_time: '2026-12-19 21:20',
            content: 'hello',
            msg_type: 'text',
            deleted: false,
            sender: { name: '主人', sender_type: 'user' }
          }
        ]
      }
    })
  )
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].text, 'hello')
})

test('fetchChatView keeps previous data on failure and never exposes raw errors', async () => {
  const s = settings({ ownerChatId: 'oc_chat' })
  const previous: BridgeChatView = {
    chatId: 'oc_chat',
    fetchedAt: 1234,
    messages: [
      {
        messageId: 'om_old',
        time: '2026-12-19 21:00',
        sender: 'owner',
        kind: 'text',
        text: 'old message',
        isReply: false
      }
    ],
    error: null
  }

  const ok = await fetchChatView(
    s,
    null,
    {
      now: () => 5555,
      run: async () =>
        JSON.stringify({
          ok: true,
          data: {
            messages: [
              {
                message_id: 'om_new',
                create_time: '2026-12-19 21:30',
                content: 'fresh',
                msg_type: 'text',
                sender: { sender_type: 'app' }
              }
            ]
          }
        })
    }
  )
  assert.equal(ok.error, null)
  assert.equal(ok.fetchedAt, 5555)
  assert.equal(ok.messages[0].messageId, 'om_new')
  assert.equal(ok.messages[0].sender, 'bot')

  const failed = await fetchChatView(s, previous, {
    now: () => 6666,
    run: async () => {
      throw new ChatError('lark-cli 超时（10 秒）')
    }
  })
  assert.equal(failed.error, 'lark-cli 超时（10 秒）')
  assert.equal(failed.fetchedAt, 1234)
  assert.deepEqual(failed.messages, previous.messages)

  const opaque = await fetchChatView(s, previous, {
    run: async () => {
      throw new Error('raw secret body should never surface')
    }
  })
  assert.equal(opaque.error, 'lark-cli 调用失败')
  assert.ok(!opaque.error?.includes('secret'))
  assert.deepEqual(opaque.messages, previous.messages)

  const otherChat = await fetchChatView(settings({ ownerChatId: 'oc_other' }), previous, {
    run: async () => {
      throw new ChatError('lark-cli 退出码 1')
    }
  })
  assert.equal(otherChat.chatId, 'oc_other')
  assert.equal(otherChat.fetchedAt, null)
  assert.deepEqual(otherChat.messages, [])
  assert.equal(otherChat.error, 'lark-cli 退出码 1')
})

test('fetchChatView reports a missing ownerChatId without running lark-cli', async () => {
  let calls = 0
  const view = await fetchChatView(settings({ ownerChatId: '' }), null, {
    run: async () => {
      calls += 1
      return '{}'
    }
  })
  assert.equal(calls, 0)
  assert.equal(view.error, '未设置 ownerChatId')
  assert.deepEqual(view.messages, [])
})

test('runLarkCli resolves lark-cli from settings PATH with settings HOME and passes args', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-lark-'))
  const binDir = path.join(dir, 'bin')
  await fs.mkdir(binDir, { recursive: true })
  const argsFile = path.join(dir, 'args.txt')
  const homeFile = path.join(dir, 'home.txt')
  const pathFile = path.join(dir, 'path.txt')
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > '${argsFile}'`,
    `printf '%s' "$HOME" > '${homeFile}'`,
    `printf '%s' "$PATH" > '${pathFile}'`,
    `printf '%s' '{"ok":true,"data":{"messages":[]}}'`
  ].join('\n')
  await fs.writeFile(path.join(binDir, 'lark-cli'), script, 'utf8')
  await fs.chmod(path.join(binDir, 'lark-cli'), 0o755)
  try {
    const s = settings({ ownerChatId: 'oc_fake', pathEnv: binDir, homeDir: path.join(dir, 'home') })
    const stdout = await runLarkCli(larkCliArgs(s.ownerChatId), larkCliEnv(s), 10_000)
    const parsed = parseChatMessagesResponse(stdout)
    assert.deepEqual(parsed, [])
    const writtenArgs = (await fs.readFile(argsFile, 'utf8')).trim().split('\n')
    assert.deepEqual(writtenArgs, larkCliArgs('oc_fake'))
    assert.equal(await fs.readFile(homeFile, 'utf8'), path.join(dir, 'home'))
    assert.equal(await fs.readFile(pathFile, 'utf8'), binDir)

    const missing = await fetchChatView(settings({ ownerChatId: 'oc_fake', pathEnv: path.join(dir, 'none') }), null, {
      run: runLarkCli
    })
    assert.ok(missing.error?.includes('找不到 lark-cli'))
    assert.deepEqual(missing.messages, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
