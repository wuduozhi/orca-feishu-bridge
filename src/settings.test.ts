import { assert, test } from 'orca/testing'
import {
  DEFAULT_SETTINGS,
  PYTHON_COMMAND,
  buildChildEnv,
  builtinQaCommand,
  builtinQaScriptPath,
  changedPersonalSettingKeys,
  childArgs,
  normalizeSettings,
  scriptPathFor
} from './settings'

test('defaults are generic and manage the bridge by default', () => {
  assert.equal(DEFAULT_SETTINGS.botHome, '')
  assert.equal(DEFAULT_SETTINGS.manageBridge, true)
  assert.equal(DEFAULT_SETTINGS.launchdLabel, '')
  assert.equal(DEFAULT_SETTINGS.automationId, '')
  assert.equal(DEFAULT_SETTINGS.ownerChatId, '')
  assert.equal(DEFAULT_SETTINGS.ownerOpenId, '')
  assert.equal(DEFAULT_SETTINGS.orcaCliCommand, 'orca')
  assert.equal(DEFAULT_SETTINGS.homeDir, '')
  assert.equal(DEFAULT_SETTINGS.pathEnv, '')
  assert.equal(DEFAULT_SETTINGS.personalWatchEnabled, false)
  assert.equal(DEFAULT_SETTINGS.pollSeconds, 60)
  assert.equal(DEFAULT_SETTINGS.watchP2P, true)
  assert.equal(DEFAULT_SETTINGS.watchGroups, true)
  assert.equal(DEFAULT_SETTINGS.maxChats, 20)
  assert.equal(DEFAULT_SETTINGS.orcaQaCommand, '')
  assert.equal(DEFAULT_SETTINGS.qaPrompt, '')
  assert.equal(DEFAULT_SETTINGS.qaPromptFile, '')
  assert.equal(DEFAULT_SETTINGS.qaDomain, '')
  assert.equal(DEFAULT_SETTINGS.qaExample, '')
  assert.equal(DEFAULT_SETTINGS.autoSendEnabled, false)
  assert.equal(DEFAULT_SETTINGS.autoSendDryRun, false)
  assert.equal(DEFAULT_SETTINGS.autoSendMinConfidence, 'high')
  assert.equal(DEFAULT_SETTINGS.autoSendAllowedChats, '')
  assert.equal(DEFAULT_SETTINGS.autoSendDenyKeywords, '')
  assert.equal(DEFAULT_SETTINGS.autoSendMaxPerHour, 5)
  assert.equal(DEFAULT_SETTINGS.reactionEmojis, 'OK,THUMBSUP,DONE,CHECK_MARK,WHITE_HEAVY_CHECK_MARK')
  assert.equal(DEFAULT_SETTINGS.draftStore, '')
  assert.equal(DEFAULT_SETTINGS.stateDir, '')
  assert.deepEqual(DEFAULT_SETTINGS.explicitKeys, [])
  assert.equal(PYTHON_COMMAND, '/usr/bin/python3')
  assert.equal(scriptPathFor(DEFAULT_SETTINGS.botHome), '')
  assert.equal(scriptPathFor('/tmp/bot'), '/tmp/bot/scripts/feishu_bridge.py')
  assert.deepEqual(childArgs('/tmp/bot'), ['-I', '/tmp/bot/scripts/feishu_bridge.py'])
  assert.deepEqual(buildChildEnv(DEFAULT_SETTINGS), {
    FEISHU_AUTOMATION_ID: '',
    FEISHU_DEBOUNCE_SECONDS: '5',
    FEISHU_OWNER_CHAT_ID: '',
    FEISHU_OWNER_OPEN_ID: '',
    FEISHU_SWEEP_SECONDS: '20',
    HOME: '',
    ORCA_CLI_COMMAND: 'orca',
    PATH: ''
  })
})

test('normalizeSettings defaults manageBridge to true unless explicitly false', () => {
  const defaults = normalizeSettings({ botHome: '/tmp/bot' })
  assert.equal(defaults.manageBridge, true)
  assert.equal(defaults.botHome, '/tmp/bot')
  assert.equal(defaults.launchdLabel, DEFAULT_SETTINGS.launchdLabel)
  assert.equal(normalizeSettings({ manageBridge: 'yes' }).manageBridge, true)
  assert.equal(normalizeSettings({ manageBridge: true }).manageBridge, true)
  assert.equal(normalizeSettings({ manageBridge: false }).manageBridge, false)
  assert.equal(normalizeSettings(null).manageBridge, true)
  assert.equal(normalizeSettings(undefined).botHome, DEFAULT_SETTINGS.botHome)
})

test('normalizeSettings accepts numbers and rejects invalid values', () => {
  const parsed = normalizeSettings({
    debounceSeconds: '3.5',
    sweepSeconds: 12,
    botHome: '   ',
    homeDir: '',
    pathEnv: 42
  })
  assert.equal(parsed.debounceSeconds, 3.5)
  assert.equal(parsed.sweepSeconds, 12)
  assert.equal(parsed.botHome, DEFAULT_SETTINGS.botHome)
  assert.equal(parsed.homeDir, DEFAULT_SETTINGS.homeDir)
  assert.equal(parsed.pathEnv, DEFAULT_SETTINGS.pathEnv)
  assert.equal(normalizeSettings({ sweepSeconds: -5 }).sweepSeconds, 20)
  assert.equal(normalizeSettings({ debounceSeconds: 'abc' }).debounceSeconds, 5)
  assert.equal(normalizeSettings({ sweepSeconds: 0 }).sweepSeconds, 0)
  assert.equal(normalizeSettings({ ownerOpenId: '  ou_x  ' }).ownerOpenId, 'ou_x')
})

test('buildChildEnv reflects overridden settings', () => {
  const env = buildChildEnv({
    ...DEFAULT_SETTINGS,
    botHome: '/tmp/x',
    manageBridge: true,
    automationId: 'auto-1',
    ownerChatId: 'oc_1',
    ownerOpenId: 'ou_1',
    debounceSeconds: 2,
    sweepSeconds: 0,
    orcaCliCommand: '/bin/orca',
    homeDir: '/home/tester',
    pathEnv: '/usr/bin'
  })
  assert.deepEqual(Object.keys(env).sort(), [
    'FEISHU_AUTOMATION_ID',
    'FEISHU_DEBOUNCE_SECONDS',
    'FEISHU_OWNER_CHAT_ID',
    'FEISHU_OWNER_OPEN_ID',
    'FEISHU_SWEEP_SECONDS',
    'HOME',
    'ORCA_CLI_COMMAND',
    'PATH'
  ])
  assert.equal(env.FEISHU_AUTOMATION_ID, 'auto-1')
  assert.equal(env.FEISHU_OWNER_CHAT_ID, 'oc_1')
  assert.equal(env.FEISHU_OWNER_OPEN_ID, 'ou_1')
  assert.equal(env.FEISHU_DEBOUNCE_SECONDS, '2')
  assert.equal(env.FEISHU_SWEEP_SECONDS, '0')
  assert.equal(env.ORCA_CLI_COMMAND, '/bin/orca')
  assert.equal(env.HOME, '/home/tester')
  assert.equal(env.PATH, '/usr/bin')
})

test('personal settings are read from dotted manifest keys and only forwarded when explicit', () => {
  const parsed = normalizeSettings({
    'personalWatch.enabled': true,
    'personalWatch.pollSeconds': 45,
    'personalWatch.watchP2P': false,
    'personalWatch.watchGroups': true,
    'personalWatch.maxChats': 8,
    orcaQaCommand: '/opt/qa',
    'autoSend.enabled': true,
    'autoSend.dryRun': true,
    'autoSend.minConfidence': 'medium',
    'autoSend.allowedChats': 'oc_a,oc_b',
    'autoSend.denyKeywords': '删除,生产',
    'autoSend.maxPerHour': 3,
    reactionEmojis: 'OK,DONE',
    draftStore: '/tmp/drafts.json',
    stateDir: '/tmp/state'
  })
  assert.equal(parsed.personalWatchEnabled, true)
  assert.equal(parsed.pollSeconds, 45)
  assert.equal(parsed.watchP2P, false)
  assert.equal(parsed.maxChats, 8)
  assert.equal(parsed.orcaQaCommand, '/opt/qa')
  assert.equal(parsed.autoSendEnabled, true)
  assert.equal(parsed.autoSendDryRun, true)
  assert.equal(parsed.autoSendMinConfidence, 'medium')
  assert.equal(parsed.autoSendAllowedChats, 'oc_a,oc_b')
  assert.equal(parsed.autoSendDenyKeywords, '删除,生产')
  assert.equal(parsed.autoSendMaxPerHour, 3)
  assert.equal(parsed.reactionEmojis, 'OK,DONE')
  assert.equal(parsed.draftStore, '/tmp/drafts.json')
  assert.equal(parsed.stateDir, '/tmp/state')

  // Unset defaults: no personal env forwarding, so bridge-config.json can supply local defaults.
  const unsetEnv = buildChildEnv(normalizeSettings({}))
  assert.equal(unsetEnv.FEISHU_PERSONAL_WATCH_ENABLED, undefined)
  assert.equal(unsetEnv.FEISHU_AUTO_SEND_ENABLED, undefined)

  const explicit = normalizeSettings(
    { 'personalWatch.enabled': true, 'autoSend.enabled': false },
    ['personalWatch.enabled', 'autoSend.enabled', 'autoSend.minConfidence']
  )
  const env = buildChildEnv(explicit)
  assert.equal(env.FEISHU_PERSONAL_WATCH_ENABLED, '1')
  assert.equal(env.FEISHU_AUTO_SEND_ENABLED, '0')
  assert.equal(env.FEISHU_AUTO_SEND_MIN_CONFIDENCE, 'high')

  const next = normalizeSettings({ 'autoSend.enabled': true })
  assert.deepEqual(changedPersonalSettingKeys(normalizeSettings({}), next), ['autoSend.enabled'])
})

test('built-in orca_qa.py path is resolved from the plugin root and forwarded to the bridge', () => {
  const script = builtinQaScriptPath('/opt/orca/plugins/feishu-bridge')
  assert.equal(script, '/opt/orca/plugins/feishu-bridge/bridge/orca_qa.py')
  assert.equal(builtinQaCommand('/opt/orca/plugins/feishu-bridge'), `python3 ${script}`)
  const env = buildChildEnv(DEFAULT_SETTINGS, '/opt/orca/plugins/feishu-bridge')
  assert.equal(env.FEISHU_QA_SCRIPT, script)
  // Default settings do not point at ~/.local/bin/orca-qa or any external command.
  assert.equal(env.FEISHU_ORCA_QA_COMMAND, undefined)
  assert.equal(DEFAULT_SETTINGS.orcaQaCommand, '')
})

test('QA prompt settings are forwarded to the bridge/qa script when explicitly set', () => {
  const parsed = normalizeSettings(
    {
      qaPrompt: '自定义模板 {asker} {source} {question}',
      qaPromptFile: '~/prompts/qa.md',
      qaDomain: '内部系统',
      qaExample: '某系统架构'
    },
    ['qaPrompt', 'qaPromptFile', 'qaDomain', 'qaExample']
  )
  assert.equal(parsed.qaPrompt, '自定义模板 {asker} {source} {question}')
  assert.equal(parsed.qaPromptFile, '~/prompts/qa.md')
  assert.equal(parsed.qaDomain, '内部系统')
  assert.equal(parsed.qaExample, '某系统架构')
  const env = buildChildEnv(parsed)
  assert.equal(env.FEISHU_QA_INSTRUCTION, '自定义模板 {asker} {source} {question}')
  assert.equal(env.FEISHU_QA_PROMPT_FILE, '~/prompts/qa.md')
  assert.equal(env.FEISHU_QA_DOMAIN, '内部系统')
  assert.equal(env.FEISHU_QA_EXAMPLE, '某系统架构')

  const unset = buildChildEnv(normalizeSettings({}))
  assert.equal(unset.FEISHU_QA_INSTRUCTION, undefined)
  assert.equal(unset.FEISHU_QA_PROMPT_FILE, undefined)
  assert.equal(unset.FEISHU_QA_DOMAIN, undefined)
  assert.equal(unset.FEISHU_QA_EXAMPLE, undefined)
})
