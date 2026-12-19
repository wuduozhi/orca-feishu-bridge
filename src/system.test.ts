import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { DEFAULT_SETTINGS, type BridgeSettings } from './settings'
import { BridgeSupervisor } from './supervisor'
import { checkLaunchd, createRealDeps, findBridgePids } from './system'

const PROBE_SCRIPT = `import json, os, subprocess, sys, time
home = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
logs = os.path.join(home, "logs")
os.makedirs(logs, exist_ok=True)
child = subprocess.Popen(["/bin/sleep", "60"])
with open(os.path.join(logs, "child.pid"), "w") as f:
    f.write(str(child.pid))
with open(os.path.join(logs, "probe.json"), "w") as f:
    json.dump({"argv": sys.argv[1:], "script": os.path.abspath(__file__), "env": dict(os.environ), "pid": os.getpid()}, f)
while True:
    time.sleep(1)
`

function isAlive(pid: number): boolean {
  const kill = process.kill as unknown as (pid: number, signal?: number) => boolean
  try {
    kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test('checkLaunchd and findBridgePids are read-only and tolerant', async () => {
  const launchd = await checkLaunchd('com.example.orca-feishu-nonexistent-label')
  assert.equal(launchd.loaded, false)
  assert.equal(launchd.error, null)
  const pids = await findBridgePids('/tmp/orca-feishu-nonexistent-script/feishu_bridge.py')
  assert.deepEqual(pids, [])
})

test('really spawns the python bridge, passes the plist env, and kills its process group on stop', async () => {
  const botHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-feishu-real-'))
  try {
    await fs.mkdir(path.join(botHome, 'scripts'), { recursive: true })
    await fs.mkdir(path.join(botHome, 'logs'), { recursive: true })
    const scriptPath = path.join(botHome, 'scripts', 'feishu_bridge.py')
    await fs.writeFile(scriptPath, PROBE_SCRIPT, 'utf8')

    const settings: BridgeSettings = {
      ...DEFAULT_SETTINGS,
      botHome,
      manageBridge: true,
      launchdLabel: 'com.example.orca-feishu-nonexistent-label',
      automationId: 'auto-test',
      ownerChatId: 'oc_test',
      ownerOpenId: 'ou_test',
      debounceSeconds: 3,
      sweepSeconds: 7,
      orcaCliCommand: '/bin/echo',
      homeDir: '/tmp',
      pathEnv: '/usr/bin:/bin'
    }
    const supervisor = new BridgeSupervisor({
      settings,
      deps: { ...createRealDeps(), tickMs: 60, backoffMs: [100], graceMs: 500, killWaitMs: 150 }
    })
    try {
      await supervisor.start()
      const probePath = path.join(botHome, 'logs', 'probe.json')
      await waitFor(async () => {
        try {
          await fs.stat(probePath)
          return true
        } catch {
          return false
        }
      })
      const probe = JSON.parse(await fs.readFile(probePath, 'utf8')) as {
        argv: string[]
        script: string
        env: Record<string, string>
        pid: number
      }
      assert.deepEqual(probe.argv, [])
      assert.equal(probe.script, scriptPath)
      // macOS's /usr/bin/python3 injects a few system variables of its own (SDKROOT, LC_CTYPE ...);
      // what the supervisor passes is exactly these eight keys.
      const expectedEnv: Record<string, string> = {
        FEISHU_AUTOMATION_ID: 'auto-test',
        FEISHU_DEBOUNCE_SECONDS: '3',
        FEISHU_OWNER_CHAT_ID: 'oc_test',
        FEISHU_OWNER_OPEN_ID: 'ou_test',
        FEISHU_SWEEP_SECONDS: '7',
        HOME: '/tmp',
        ORCA_CLI_COMMAND: '/bin/echo',
        PATH: '/usr/bin:/bin'
      }
      for (const [key, value] of Object.entries(expectedEnv)) {
        assert.equal(probe.env[key], value, `env ${key}`)
      }
      const childPid = Number(await fs.readFile(path.join(botHome, 'logs', 'child.pid'), 'utf8'))
      assert.ok(childPid > 0)
      assert.equal(isAlive(probe.pid), true)
      assert.equal(isAlive(childPid), true)
      assert.equal(supervisor.status().state, 'running')
      assert.equal(supervisor.status().pid, probe.pid)
      assert.equal(supervisor.status().restarts, 0)

      await supervisor.stop()
      await waitFor(() => !isAlive(probe.pid) && !isAlive(childPid))
      assert.equal(supervisor.status().state, 'disabled')
      assert.equal(supervisor.status().pid, null)
    } finally {
      await supervisor.stop()
    }
  } finally {
    await fs.rm(botHome, { recursive: true, force: true })
  }
})
