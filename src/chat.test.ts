import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  CHAT_IMAGE_CONCURRENCY,
  CHAT_IMAGE_DEV_REL_DIR,
  CHAT_IMAGE_INSTALLED_REL_DIR,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_RETRY_MS,
  CHAT_IMAGE_SIPS_TIMEOUT_MS,
  CHAT_IMAGE_TIMEOUT_MS,
  CHAT_IMAGE_TIMEOUT_RETRY_MS,
  CHAT_MAX_IMAGES,
  CHAT_MAX_MESSAGES,
  CHAT_TEXT_MAX_CHARS,
  ChatError,
  chatImageFileName,
  chatImageLocationForRoot,
  chatImageRetryMs,
  createChatImageCache,
  extractImageKeys,
  fetchChatView,
  larkCliArgs,
  larkCliEnv,
  normalizeChatKind,
  normalizeChatMessages,
  normalizeChatSender,
  parseChatMessagesResponse,
  pruneChatImages,
  resolveChatImages,
  runLarkCli,
  writeChatImageFile,
  type CachedChatImage
} from './chat'
import type { BridgeChatMessage, BridgeChatView } from './protocol'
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
  assert.equal(normalizeChatSender({ sender_type: 'app', name: '测试机器人' }), 'bot')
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
      sender: { name: '测试机器人', sender_type: 'app' }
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
    ['om_4', 'om_3', 'om_2', 'om_1']
  )
  assert.equal(messages[0].sender, 'owner')
  assert.equal(messages[0].kind, 'other')
  assert.equal(messages[0].text, 'readme.txt')
  assert.equal(messages[0].isReply, false)
  assert.equal(messages[1].text, '[image]')
  assert.equal(messages[2].sender, 'bot')
  assert.equal(messages[2].kind, 'post')
  assert.equal(messages[2].text, '**回复** 详情')
  assert.equal(messages[2].isReply, true)
  assert.equal(messages[3].sender, 'owner')
  assert.equal(messages[3].kind, 'text')
  assert.equal(messages[3].text, 'abc d')
  assert.equal(messages[3].isReply, false)
})

test('orders newest first, keeps the newest N and truncates long text', () => {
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
  // The 30 newest are om_0..om_29; newest first means om_0 begins the list and om_29 ends it.
  assert.equal(messages[0].messageId, 'om_0')
  assert.equal(messages[messages.length - 1].messageId, 'om_29')
  assert.ok(messages[0].time > messages[messages.length - 1].time)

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
        isReply: false,
        images: []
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


test('extracts image keys from post markers, image messages and JSON, stripping markers from text', () => {
  assert.deepEqual(
    extractImageKeys(
      '![Image](img_v3_0218h_d594e7de-21a1-40c2-a76c-36f7e901e09g)\n这个图片展示不了也',
      'post'
    ),
    ['img_v3_0218h_d594e7de-21a1-40c2-a76c-36f7e901e09g']
  )
  assert.deepEqual(extractImageKeys('[Image: img_v3_0218h_6fed585d-3050-4a6d-8359-3c1e40cfb19g]', 'image'), [
    'img_v3_0218h_6fed585d-3050-4a6d-8359-3c1e40cfb19g'
  ])
  assert.deepEqual(extractImageKeys('{"image_key":"img_v3_0218h_test_json_key_123"}', 'image'), [
    'img_v3_0218h_test_json_key_123'
  ])
  // Ordinary prose mentioning a truncated `img_v3_…` token must not trigger a download.
  assert.deepEqual(extractImageKeys('聊天记录里图片消息现在只显示成一串 `img_v3_…` 文字', 'post'), [])
  assert.deepEqual(extractImageKeys('![Image](img_v3_…)\n看这张', 'text'), [])
})

test('normalizes image messages and mixed post messages keeping text', () => {
  const messages = normalizeChatMessages([
    {
      message_id: 'om_post',
      create_time: '2026-12-19 21:20',
      msg_type: 'post',
      deleted: false,
      content: '![Image](img_v3_0218h_d594e7de-21a1-40c2-a76c-36f7e901e09g)\n这个图片展示不了也',
      sender: { sender_type: 'user' }
    },
    {
      message_id: 'om_image',
      create_time: '2026-12-19 21:21',
      msg_type: 'image',
      deleted: false,
      content: '[Image: img_v3_0218h_6fed585d-3050-4a6d-8359-3c1e40cfb19g]',
      sender: { sender_type: 'app' }
    },
    {
      message_id: 'om_json_image',
      create_time: '2026-12-19 21:22',
      msg_type: 'image',
      deleted: false,
      content: '{"image_key":"img_v3_0218h_test_json_key_123"}',
      sender: { sender_type: 'app' }
    }
  ])
  assert.deepEqual(
    messages.map((m) => m.messageId),
    ['om_json_image', 'om_image', 'om_post']
  )
  assert.equal(messages[2].text, '这个图片展示不了也')
  assert.equal(messages[2].images.length, 1)
  assert.equal(messages[2].images[0].fileKey, 'img_v3_0218h_d594e7de-21a1-40c2-a76c-36f7e901e09g')
  assert.equal(messages[2].images[0].src, null)
  assert.equal(messages[1].text, '')
  assert.equal(messages[1].images[0].fileKey, 'img_v3_0218h_6fed585d-3050-4a6d-8359-3c1e40cfb19g')
  assert.equal(messages[0].text, '')
  assert.equal(messages[0].images[0].fileKey, 'img_v3_0218h_test_json_key_123')
})

function imageMessage(
  messageId: string,
  fileKeys: string[],
  time = '2026-12-19 21:20'
): BridgeChatMessage {
  return {
    messageId,
    time,
    sender: 'owner',
    kind: 'other',
    text: '',
    isReply: false,
    images: fileKeys.map((fileKey) => ({ messageId, fileKey, src: null, note: null }))
  }
}

/** Mirrors Orca's isPluginDeclarativeImagePath (declarative/components panel Image `src` rule). */
function isPluginDeclarativeImagePath(value: string): boolean {
  return (
    /\.(?:png|jpe?g|webp)$/i.test(value) &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) &&
    !/[\\\0?#]/.test(value) &&
    value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  )
}

test('chatImageLocationForRoot uses .git/chat-images for installed roots and .orca/chat-images for dev checkouts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-loc-'))
  try {
    const installed = await chatImageLocationForRoot(root)
    assert.equal(installed.relDir, CHAT_IMAGE_INSTALLED_REL_DIR)
    assert.equal(installed.dir, path.join(path.resolve(root), '.git', 'chat-images'))

    // A `.git` directory we created for thumbnails has no HEAD: still an installed root.
    await fs.mkdir(path.join(root, '.git'), { recursive: true })
    assert.equal((await chatImageLocationForRoot(root)).relDir, CHAT_IMAGE_INSTALLED_REL_DIR)

    // A real checkout has `.git/HEAD`.
    await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    const dev = await chatImageLocationForRoot(root)
    assert.equal(dev.relDir, CHAT_IMAGE_DEV_REL_DIR)
    assert.equal(dev.dir, path.join(path.resolve(root), '.orca', 'chat-images'))

    // Worktrees/submodules have a `.git` file.
    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-loc-wt-'))
    try {
      await fs.writeFile(path.join(worktree, '.git'), 'gitdir: /elsewhere\n', 'utf8')
      assert.equal((await chatImageLocationForRoot(worktree)).relDir, CHAT_IMAGE_DEV_REL_DIR)
    } finally {
      await fs.rm(worktree, { recursive: true, force: true })
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('resolveChatImages caches thumbnails, regenerates missing files, respects the count limit and retries failures', async () => {
  const imagesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-cache-'))
  try {
    const cache = createChatImageCache()
    let now = 1000
    let loads = 0
    let active = 0
    let maxActive = 0
    const deps = {
      imagesDir,
      now: () => now,
      loadImage: async (_settings: BridgeSettings, messageId: string, fileKey: string): Promise<CachedChatImage> => {
        loads += 1
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        try {
          if (fileKey.includes('bad')) {
            return { src: null, bytes: 0, note: '下载失败', fetchedAt: now }
          }
          const fileName = chatImageFileName(messageId, fileKey)
          await fs.writeFile(path.join(imagesDir, fileName), Buffer.from([0xff, 0xd8, 0xff]))
          return { src: `${CHAT_IMAGE_INSTALLED_REL_DIR}/${fileName}`, bytes: 3, note: null, fetchedAt: now }
        } finally {
          active -= 1
        }
      }
    }
    const okSettings = settings()
    const first = await resolveChatImages(okSettings, [imageMessage('om_1', ['good_key_123456'])], cache, deps)
    const expectedName = chatImageFileName('om_1', 'good_key_123456')
    assert.equal(first[0].images[0].src, `${CHAT_IMAGE_INSTALLED_REL_DIR}/${expectedName}`)
    assert.equal(first[0].images[0].note, null)
    assert.ok(isPluginDeclarativeImagePath(first[0].images[0].src ?? ''))
    assert.equal(loads, 1)

    // Cache hit: no new load, even for manual/periodic refreshes.
    now = 2000
    const second = await resolveChatImages(okSettings, [imageMessage('om_1', ['good_key_123456'])], cache, deps)
    assert.equal(second[0].images[0].src, `${CHAT_IMAGE_INSTALLED_REL_DIR}/${expectedName}`)
    assert.equal(loads, 1)

    // If the file vanished (reinstall/prune), the cache entry is regenerated.
    await fs.rm(path.join(imagesDir, expectedName), { force: true })
    const regenerated = await resolveChatImages(okSettings, [imageMessage('om_1', ['good_key_123456'])], cache, deps)
    assert.equal(regenerated[0].images[0].src, `${CHAT_IMAGE_INSTALLED_REL_DIR}/${expectedName}`)
    assert.equal(loads, 2)

    // Failures are cached for CHAT_IMAGE_RETRY_MS and then retried.
    const failed = await resolveChatImages(okSettings, [imageMessage('om_bad', ['bad_key_123456'])], cache, deps)
    assert.equal(failed[0].images[0].src, null)
    assert.equal(failed[0].images[0].note, '下载失败')
    assert.equal(loads, 3)
    await resolveChatImages(okSettings, [imageMessage('om_bad', ['bad_key_123456'])], cache, deps)
    assert.equal(loads, 3)
    now += 15_000
    await resolveChatImages(okSettings, [imageMessage('om_bad', ['bad_key_123456'])], cache, deps)
    assert.equal(loads, 3)
    now += 46_000
    await resolveChatImages(okSettings, [imageMessage('om_bad', ['bad_key_123456'])], cache, deps)
    assert.equal(loads, 4)

    // Only the newest CHAT_MAX_IMAGES images are considered, and all of them get a src.
    // Messages are newest-first, so om_many_7 is at index 0 and om_many_0 is at the end.
    const many: BridgeChatMessage[] = []
    for (let i = 7; i >= 0; i -= 1) many.push(imageMessage(`om_many_${i}`, [`key_${i}_123456`], `2026-12-19 21:${10 + i}`))
    loads = 0
    maxActive = 0
    const limited = await resolveChatImages(okSettings, many, createChatImageCache(), { ...deps, now: () => 10_000 })
    assert.equal(loads, CHAT_MAX_IMAGES)
    assert.equal(maxActive, CHAT_IMAGE_CONCURRENCY)
    // Oldest two (om_many_1/0) weren't considered; newest six got thumbnails.
    for (const message of limited.slice(0, 6)) {
      const src = message.images[0].src ?? ''
      assert.ok(src.startsWith(`${CHAT_IMAGE_INSTALLED_REL_DIR}/`))
      assert.ok(isPluginDeclarativeImagePath(src))
    }
    assert.equal(limited[6].images[0].src, null)
    assert.equal(limited[7].images[0].src, null)
  } finally {
    await fs.rm(imagesDir, { recursive: true, force: true })
  }
})

test('image download settings allow slow downloads and retry timeouts after 15s', async () => {
  assert.equal(CHAT_IMAGE_TIMEOUT_MS, 30_000)
  assert.equal(CHAT_IMAGE_SIPS_TIMEOUT_MS, 5_000)
  assert.equal(CHAT_IMAGE_CONCURRENCY, 2)
  assert.equal(CHAT_IMAGE_TIMEOUT_RETRY_MS, 15_000)
  assert.equal(CHAT_IMAGE_RETRY_MS, 60_000)
  assert.equal(chatImageRetryMs('下载超时'), 15_000)
  assert.equal(chatImageRetryMs('下载失败'), 60_000)

  const imagesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-timeout-'))
  try {
    const cache = createChatImageCache()
    let now = 1000
    let timeoutLoads = 0
    const timeoutDeps = {
      imagesDir,
      now: () => now,
      loadImage: async (): Promise<CachedChatImage> => {
        timeoutLoads += 1
        return { src: null, bytes: 0, note: '下载超时', fetchedAt: now }
      }
    }
    const first = await resolveChatImages(
      settings(),
      [imageMessage('om_timeout', ['timeout_key_123456'])],
      cache,
      timeoutDeps
    )
    assert.equal(first[0].images[0].note, '下载超时')
    assert.equal(timeoutLoads, 1)
    // Not retried before 15 seconds.
    now += 14_000
    await resolveChatImages(settings(), [imageMessage('om_timeout', ['timeout_key_123456'])], cache, timeoutDeps)
    assert.equal(timeoutLoads, 1)
    // Retried once 15 seconds have passed.
    now += 1_000
    const retried = await resolveChatImages(
      settings(),
      [imageMessage('om_timeout', ['timeout_key_123456'])],
      cache,
      timeoutDeps
    )
    assert.equal(retried[0].images[0].note, '下载超时')
    assert.equal(timeoutLoads, 2)
  } finally {
    await fs.rm(imagesDir, { recursive: true, force: true })
  }
})

test('dev checkout image paths (.orca/chat-images) are also valid Image paths', () => {
  const name = chatImageFileName('om_1', 'key_123456789')
  assert.ok(isPluginDeclarativeImagePath(`${CHAT_IMAGE_INSTALLED_REL_DIR}/${name}`))
  assert.ok(isPluginDeclarativeImagePath(`${CHAT_IMAGE_DEV_REL_DIR}/${name}`))
  assert.match(`${CHAT_IMAGE_INSTALLED_REL_DIR}/${name}`, /^\.git\/chat-images\/[0-9a-f]{40}\.jpg$/)
  assert.match(`${CHAT_IMAGE_DEV_REL_DIR}/${name}`, /^\.orca\/chat-images\/[0-9a-f]{40}\.jpg$/)
})

test('pruneChatImages keeps current snapshot files and the newest 30, deleting older ones', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-prune-'))
  try {
    const names: string[] = []
    const base = 1_700_000_000_000
    for (let i = 0; i < 35; i += 1) {
      const name = chatImageFileName('om_prune', `file_${i}`)
      names.push(name)
      await fs.writeFile(path.join(dir, name), Buffer.from([0xff, 0xd8, 0xff]))
      const time = new Date(base + i * 1000)
      await fs.utimes(path.join(dir, name), time, time)
    }
    const keepName = chatImageFileName('om_prune', 'keep')
    await fs.writeFile(path.join(dir, keepName), Buffer.from([0xff, 0xd8, 0xff]))
    const oldest = new Date(base - 10_000)
    await fs.utimes(path.join(dir, keepName), oldest, oldest)
    await fs.writeFile(path.join(dir, 'unrelated.txt'), 'keep me', 'utf8')

    await pruneChatImages(dir, new Set([keepName]))
    const remaining = new Set(await fs.readdir(dir))
    assert.ok(remaining.has(keepName))
    assert.ok(remaining.has('unrelated.txt'))
    assert.equal(remaining.size, 32) // keepName + 30 newest + unrelated.txt
    for (let i = 0; i < 5; i += 1) assert.ok(!remaining.has(names[i]))
    for (let i = 5; i < 35; i += 1) assert.ok(remaining.has(names[i]))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('writeChatImageFile refuses paths escaping the plugin root and rejects bad file names', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-root-'))
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-outside-'))
  try {
    const location = await chatImageLocationForRoot(root)
    const fileName = chatImageFileName('om_1', 'key_123456789')

    // Normal write succeeds inside the plugin root.
    await writeChatImageFile(location, fileName, Buffer.from([0xff, 0xd8, 0xff]))
    assert.equal(path.dirname(location.dir), path.join(path.resolve(root), '.git'))

    await assert.rejects(async () => writeChatImageFile(location, '../escape.jpg', Buffer.from([1])))
    await assert.rejects(async () => writeChatImageFile(location, 'not-a-hash.jpg', Buffer.from([1])))

    // A symlinked chat-images directory pointing outside the root is refused.
    const symRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-sym-'))
    try {
      const symLocation = await chatImageLocationForRoot(symRoot)
      await fs.mkdir(path.join(symRoot, '.git'), { recursive: true })
      await fs.symlink(outside, symLocation.dir)
      await assert.rejects(async () => writeChatImageFile(symLocation, fileName, Buffer.from([1])))
      assert.deepEqual(await fs.readdir(outside), [])
    } finally {
      await fs.rm(symRoot, { recursive: true, force: true })
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(outside, { recursive: true, force: true })
  }
})

test('loadChatImage downloads to /tmp, runs sips, writes a JPEG under the images dir and removes temp files', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-unit-'))
  const imagesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-chatimg-out-'))
  try {
    const cache = createChatImageCache()
    let sipsCalls = 0
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
    const resolved = await resolveChatImages(settings({ ownerChatId: 'oc_x' }), [imageMessage('om_1', ['key_good_123456'])], cache, {
      tmpRoot,
      imagesDir,
      now: () => 42,
      run: async (args) => {
        const outIndex = args.indexOf('--output')
        assert.ok(outIndex > 0)
        const outPath = args[outIndex + 1]
        assert.ok(outPath.startsWith(tmpRoot))
        assert.ok(args.includes('+messages-resources-download'))
        await fs.writeFile(outPath, Buffer.from([1, 2, 3]))
        return JSON.stringify({ ok: true, data: { saved_path: outPath } })
      },
      runSips: async (command, args) => {
        sipsCalls += 1
        assert.equal(command, '/usr/bin/sips')
        assert.ok(args.includes('-Z'))
        assert.ok(args.includes('480'))
        const outIndex = args.indexOf('--out')
        await fs.writeFile(args[outIndex + 1], jpegBytes)
        return ''
      }
    })
    const image = resolved[0].images[0]
    const fileName = chatImageFileName('om_1', 'key_good_123456')
    assert.equal(image.note, null)
    assert.equal(image.src, `${CHAT_IMAGE_INSTALLED_REL_DIR}/${fileName}`)
    assert.deepEqual(await fs.readFile(path.join(imagesDir, fileName)), jpegBytes)
    assert.equal(sipsCalls, 1)
    // The temporary download directory was cleaned up.
    assert.deepEqual(await fs.readdir(tmpRoot), [])

    // Oversized thumbnails are skipped with a placeholder instead of being written.
    const oversized = await resolveChatImages(settings({ ownerChatId: 'oc_x' }), [imageMessage('om_big', ['key_big_123456'])], createChatImageCache(), {
      tmpRoot,
      imagesDir,
      now: () => 43,
      run: async (args) => {
        const outPath = args[args.indexOf('--output') + 1]
        await fs.writeFile(outPath, Buffer.from([1]))
        return JSON.stringify({ ok: true, data: {} })
      },
      runSips: async (_command, args) => {
        const outPath = args[args.indexOf('--out') + 1]
        await fs.writeFile(outPath, Buffer.alloc(CHAT_IMAGE_MAX_BYTES + 1, 1))
        return ''
      }
    })
    assert.equal(oversized[0].images[0].src, null)
    assert.equal(oversized[0].images[0].note, '图片过大')
    assert.equal((await fs.readdir(imagesDir)).length, 1)
    assert.deepEqual(await fs.readdir(tmpRoot), [])

    // If writing the thumbnail fails, the panel gets the placeholder note.
    const blockedDir = path.join(tmpRoot, 'blocked')
    await fs.writeFile(blockedDir, 'not a directory', 'utf8')
    const saveFailed = await resolveChatImages(settings({ ownerChatId: 'oc_x' }), [imageMessage('om_save', ['key_save_123456'])], createChatImageCache(), {
      tmpRoot,
      imagesDir: blockedDir,
      now: () => 44,
      run: async (args) => {
        const outPath = args[args.indexOf('--output') + 1]
        await fs.writeFile(outPath, Buffer.from([1]))
        return JSON.stringify({ ok: true, data: {} })
      },
      runSips: async (_command, args) => {
        const outPath = args[args.indexOf('--out') + 1]
        await fs.writeFile(outPath, jpegBytes)
        return ''
      }
    })
    assert.equal(saveFailed[0].images[0].src, null)
    assert.equal(saveFailed[0].images[0].note, '保存失败')
    await fs.rm(blockedDir, { force: true })
    assert.deepEqual(await fs.readdir(tmpRoot), [])
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
    await fs.rm(imagesDir, { recursive: true, force: true })
  }
})
