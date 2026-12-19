import { assert, test } from 'orca/testing'
import {
  DEFAULT_SETTINGS,
  PYTHON_COMMAND,
  buildChildEnv,
  childArgs,
  normalizeSettings,
  scriptPathFor
} from './settings'

test('defaults mirror the launchd plist and manage the bridge by default', () => {
  assert.equal(DEFAULT_SETTINGS.botHome, '/Users/wdz/.orca/bots/github')
  assert.equal(DEFAULT_SETTINGS.manageBridge, true)
  assert.equal(DEFAULT_SETTINGS.launchdLabel, 'com.xiaozhi.feishu-bridge')
  assert.equal(PYTHON_COMMAND, '/usr/bin/python3')
  assert.equal(scriptPathFor(DEFAULT_SETTINGS.botHome), '/Users/wdz/.orca/bots/github/scripts/feishu_bridge.py')
  assert.deepEqual(childArgs(DEFAULT_SETTINGS.botHome), [
    '-I',
    '/Users/wdz/.orca/bots/github/scripts/feishu_bridge.py'
  ])
  assert.deepEqual(buildChildEnv(DEFAULT_SETTINGS), {
    FEISHU_AUTOMATION_ID: 'bfddeffe-45c8-4107-97ab-09f6b9ebf351',
    FEISHU_DEBOUNCE_SECONDS: '5',
    FEISHU_OWNER_CHAT_ID: 'oc_cfd5693fa6af5ee498bc1c1fc73a7674',
    FEISHU_SWEEP_SECONDS: '20',
    HOME: '/Users/wdz',
    ORCA_CLI_COMMAND: '/usr/local/bin/orca',
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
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
})

test('buildChildEnv reflects overridden settings', () => {
  const env = buildChildEnv({
    ...DEFAULT_SETTINGS,
    botHome: '/tmp/x',
    manageBridge: true,
    automationId: 'auto-1',
    ownerChatId: 'oc_1',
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
    'FEISHU_SWEEP_SECONDS',
    'HOME',
    'ORCA_CLI_COMMAND',
    'PATH'
  ])
  assert.equal(env.FEISHU_AUTOMATION_ID, 'auto-1')
  assert.equal(env.FEISHU_OWNER_CHAT_ID, 'oc_1')
  assert.equal(env.FEISHU_DEBOUNCE_SECONDS, '2')
  assert.equal(env.FEISHU_SWEEP_SECONDS, '0')
  assert.equal(env.ORCA_CLI_COMMAND, '/bin/orca')
  assert.equal(env.HOME, '/home/tester')
  assert.equal(env.PATH, '/usr/bin')
})
