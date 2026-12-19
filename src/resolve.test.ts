import { assert, test } from 'orca/testing'
import {
  OWNER_OPEN_ID_CACHE_KEY,
  ownerOpenIdLookupArgs,
  parseAutomationId,
  parseOwnerChatIdFromTopics,
  parseOwnerOpenIdFromMessages,
  resolvePathEnv,
  resolveSettings,
  type ResolveSettingsDeps,
  type ResolutionStorage
} from './resolve'
import { normalizeSettings } from './settings'

const ORCA_LIST = JSON.stringify({
  ok: true,
  result: { automations: [{ id: 'auto-123', name: '别的' }, { id: 'auto-feishu', name: '飞书消息处理' }] }
})

function memoryStorage(initial: Record<string, unknown> = {}): ResolutionStorage & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...initial }
  return {
    data,
    get: async (key) => (key in data ? data[key] : null),
    set: async (key, value) => {
      data[key] = value
    }
  }
}

test('parse helpers read topics, lark-cli senders and automation lists', () => {
  assert.equal(
    parseOwnerChatIdFromTopics(
      JSON.stringify({
        topics: [{ feishu_chat_ids: [] }, { feishu_chat_ids: ['', 'oc_first', 'oc_second'] }]
      })
    ),
    'oc_first'
  )
  assert.equal(parseOwnerChatIdFromTopics('{"topics":"nope"}'), '')
  assert.equal(parseOwnerChatIdFromTopics('not json'), '')

  const messages = JSON.stringify({
    ok: true,
    data: {
      messages: [
        { sender: { id: 'cli_bot', sender_type: 'app' } },
        { sender: { id: 'ou_owner', sender_type: 'user' } },
        { sender: { id: 'ou_other', sender_type: 'user' } }
      ]
    }
  })
  assert.equal(parseOwnerOpenIdFromMessages(messages), 'ou_owner')
  assert.equal(parseOwnerOpenIdFromMessages('{"ok":false}'), '')
  assert.deepEqual(ownerOpenIdLookupArgs('oc_1'), [
    'im',
    '+chat-messages-list',
    '--as',
    'bot',
    '--chat-id',
    'oc_1',
    '--page-size',
    '10',
    '--no-reactions'
  ])

  assert.equal(parseAutomationId(ORCA_LIST), 'auto-feishu')
  assert.equal(parseAutomationId('{"automations":[{"id":"a2","name":"飞书消息处理"}]}'), 'a2')
  assert.equal(parseAutomationId('{"ok":true,"result":{"items":[{"id":"a3","name":"飞书消息处理"}]}}'), 'a3')
  assert.equal(parseAutomationId('{"ok":true,"result":{"automations":[]}}'), '')
  assert.equal(parseAutomationId('not json'), '')
})

test('resolvePathEnv keeps explicit PATH and appends Homebrew/local bins for auto PATH', () => {
  assert.equal(resolvePathEnv('/custom/bin', '/usr/bin'), '/custom/bin')
  assert.equal(resolvePathEnv('', ''), '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin')
  const auto = resolvePathEnv('', '/usr/bin:/bin')
  assert.equal(auto, '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin')
  const already = resolvePathEnv('', '/opt/homebrew/bin:/usr/local/bin:/usr/bin')
  assert.equal(already, '/opt/homebrew/bin:/usr/local/bin:/usr/bin')
})

test('explicit settings win and no detection commands run', async () => {
  let calls = 0
  const raw = normalizeSettings({
    botHome: '/opt/bot',
    ownerChatId: 'oc_setting',
    ownerOpenId: 'ou_setting',
    automationId: 'auto-setting',
    homeDir: '/home/me',
    pathEnv: '/usr/bin'
  })
  const result = await resolveSettings(raw, {
    env: { HOME: '/elsewhere', PATH: '/bin' },
    run: async () => {
      calls += 1
      return '{}'
    }
  })
  assert.equal(calls, 0)
  assert.equal(result.settings.botHome, '/opt/bot')
  assert.equal(result.settings.ownerOpenId, 'ou_setting')
  assert.equal(result.resolution.botHome, 'setting')
  assert.equal(result.resolution.ownerChatId, 'setting')
  assert.equal(result.resolution.ownerOpenId, 'setting')
  assert.equal(result.resolution.automationId, 'setting')
  assert.equal(result.resolution.homeDir, 'setting')
  assert.equal(result.resolution.pathEnv, 'setting')
})

test('auto-detects botHome, ownerChatId, ownerOpenId (bridge-config) and automationId', async () => {
  const commands: Array<{ command: string; args: string[]; env: Record<string, string> }> = []
  const files: Record<string, string> = {
    '/home/u/.orca/bots/alpha/feishu/topics.json': JSON.stringify({
      topics: [{ slug: 't', feishu_chat_ids: ['oc_from_topics'] }]
    }),
    '/home/u/.orca/bots/alpha/feishu/bridge-config.json': JSON.stringify({
      ownerOpenId: 'ou_from_config',
      ownerChatId: 'oc_from_config'
    })
  }
  const deps: ResolveSettingsDeps = {
    env: { HOME: '/home/u', PATH: '/usr/bin:/bin' },
    readdir: async (dir) => {
      assert.equal(dir, '/home/u/.orca/bots')
      return ['alpha', 'beta', '.hidden']
    },
    stat: async (target) => {
      if (target === '/home/u/.orca/bots/alpha/scripts/feishu_bridge.py') {
        return { isFile: () => true, isDirectory: () => false, size: 1, mtimeMs: 0 }
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    readFile: async (file) => {
      if (file in files) return files[file]
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    run: async (command, args, env) => {
      commands.push({ command, args, env })
      if (command === 'orca') return ORCA_LIST
      throw new Error('unexpected command')
    }
  }
  const result = await resolveSettings(normalizeSettings({ manageBridge: true }), deps)
  assert.equal(result.settings.botHome, '/home/u/.orca/bots/alpha')
  assert.equal(result.settings.ownerChatId, 'oc_from_topics')
  assert.equal(result.settings.ownerOpenId, 'ou_from_config')
  assert.equal(result.settings.automationId, 'auto-feishu')
  assert.equal(result.settings.homeDir, '/home/u')
  assert.equal(result.settings.pathEnv, '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin')
  assert.deepEqual(result.resolution, {
    botHome: 'detected',
    ownerChatId: 'topics',
    ownerOpenId: 'bridge-config',
    automationId: 'detected',
    homeDir: 'environment',
    pathEnv: 'environment',
    botHomeError: null,
    ownerOpenIdError: null,
    automationIdError: null
  })
  assert.equal(commands.length, 1)
  assert.equal(commands[0].command, 'orca')
  assert.deepEqual(commands[0].args, ['automations', 'list', '--json'])
  assert.equal(commands[0].env.HOME, '/home/u')
  assert.ok(commands[0].env.PATH.includes('/opt/homebrew/bin'))
})

test('surfaces the set-botHome state when candidates are missing or ambiguous', async () => {
  const deps = (names: string[]): ResolveSettingsDeps => ({
    env: { HOME: '/home/u', PATH: '/usr/bin' },
    readdir: async () => names,
    stat: async (target) => {
      if (names.some((name) => target === `/home/u/.orca/bots/${name}/scripts/feishu_bridge.py`)) {
        return { isFile: () => true, isDirectory: () => false, size: 1, mtimeMs: 0 }
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    readFile: async () => {
      throw new Error('unexpected read')
    },
    run: async () => {
      throw new Error('unexpected run')
    }
  })
  const empty = await resolveSettings(
    normalizeSettings({ automationId: 'auto-set', ownerOpenId: 'ou_set' }),
    deps([])
  )
  assert.equal(empty.settings.botHome, '')
  assert.equal(empty.resolution.botHome, 'missing')
  assert.ok(empty.resolution.botHomeError?.includes('未设置 botHome'))

  const ambiguous = await resolveSettings(
    normalizeSettings({ automationId: 'auto-set', ownerOpenId: 'ou_set' }),
    deps(['one', 'two'])
  )
  assert.equal(ambiguous.settings.botHome, '')
  assert.equal(ambiguous.resolution.botHome, 'ambiguous')
  assert.ok(ambiguous.resolution.botHomeError?.includes('one'))
  assert.ok(ambiguous.resolution.botHomeError?.includes('two'))
})

test('detects ownerOpenId from lark-cli, caches it in storage, then reuses the cache', async () => {
  const storage = memoryStorage()
  let larkCalls = 0
  const baseDeps = (allowLark: boolean): ResolveSettingsDeps => ({
    env: { HOME: '/home/u', PATH: '/usr/bin:/bin' },
    readFile: async (file) => {
      if (file.endsWith('topics.json')) {
        return JSON.stringify({ topics: [{ feishu_chat_ids: ['oc_chat'] }] })
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    run: async (command, args) => {
      if (command === 'lark-cli') {
        larkCalls += 1
        assert.ok(allowLark, 'lark-cli should not be called when the cache is warm')
        assert.deepEqual(args, ownerOpenIdLookupArgs('oc_chat'))
        return JSON.stringify({
          ok: true,
          data: {
            messages: [
              { sender: { id: 'cli_bot', sender_type: 'app' } },
              { sender: { id: 'ou_detected', sender_type: 'user' } }
            ]
          }
        })
      }
      if (command === 'orca') return ORCA_LIST
      throw new Error('unexpected command')
    },
    storage,
    now: () => 12345
  })
  const raw = normalizeSettings({ botHome: '/home/u/.orca/bots/alpha' })
  const first = await resolveSettings(raw, baseDeps(true))
  assert.equal(first.settings.ownerChatId, 'oc_chat')
  assert.equal(first.settings.ownerOpenId, 'ou_detected')
  assert.equal(first.resolution.ownerOpenId, 'lark-cli')
  assert.equal(larkCalls, 1)
  assert.deepEqual(storage.data[OWNER_OPEN_ID_CACHE_KEY], {
    chatId: 'oc_chat',
    ownerOpenId: 'ou_detected',
    detectedAt: 12345
  })

  const second = await resolveSettings(raw, baseDeps(false))
  assert.equal(second.settings.ownerOpenId, 'ou_detected')
  assert.equal(second.resolution.ownerOpenId, 'cache')
  assert.equal(larkCalls, 1)
})

test('reports safe errors when lark-cli and orca CLI are unavailable', async () => {
  const result = await resolveSettings(normalizeSettings({ botHome: '/home/u/.orca/bots/alpha' }), {
    env: { HOME: '/home/u', PATH: '/usr/bin:/bin' },
    readFile: async (file) => {
      if (file.endsWith('topics.json')) {
        return JSON.stringify({ topics: [{ feishu_chat_ids: ['oc_chat'] }] })
      }
      throw new Error('ENOENT')
    },
    run: async () => {
      throw new Error('raw secret stderr should not surface')
    }
  })
  assert.equal(result.settings.ownerOpenId, '')
  assert.equal(result.settings.automationId, '')
  assert.equal(result.resolution.ownerOpenId, 'missing')
  assert.equal(result.resolution.automationId, 'missing')
  assert.ok(result.resolution.ownerOpenIdError?.includes('ownerOpenId'))
  assert.ok(result.resolution.automationIdError?.includes('automationId'))
  assert.ok(!JSON.stringify(result.resolution).includes('raw secret'))
})
