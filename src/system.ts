import { execFile, spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import type { LaunchdCheckResult, ManagedChild, SpawnChildOptions, SupervisorDeps } from './supervisor'

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function runCommand(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }))
      } else {
        resolve({ stdout, stderr })
      }
    })
  })
}

/** True when launchd reports the service as loaded. Read-only: never bootstraps or boots out. */
export async function checkLaunchd(label: string): Promise<LaunchdCheckResult> {
  if (process.platform !== 'darwin' || !label) return { loaded: false, error: null }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  try {
    await runCommand('/bin/launchctl', ['print', `gui/${uid}/${label}`], 2000)
    return { loaded: true, error: null }
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    // Non-zero exit (number) is launchctl's "service not found / not loaded".
    if (typeof code === 'number') return { loaded: false, error: null }
    return { loaded: false, error: errorMessage(err) }
  }
}

/** PIDs whose command line mentions the bridge script, excluding this worker. */
export async function findBridgePids(scriptPath: string): Promise<number[]> {
  if (!scriptPath) return []
  try {
    const { stdout } = await runCommand('/usr/bin/pgrep', ['-f', scriptPath], 2000)
    const self = typeof process.pid === 'number' ? process.pid : -1
    return stdout
      .split(/\s+/)
      .map((part) => Number(part))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== self)
  } catch {
    // pgrep exits 1 when nothing matches.
    return []
  }
}

/** Spawns the child with launchd-equivalent stdout/stderr redirection and its own process group. */
export function spawnBridgeChild(options: SpawnChildOptions): ManagedChild {
  let outFd: number | null = null
  let errFd: number | null = null
  try {
    outFd = openSync(options.outLog, 'a')
    errFd = openSync(options.errLog, 'a')
  } catch {
    if (outFd !== null) {
      try {
        closeSync(outFd)
      } catch {
        // ignore
      }
      outFd = null
    }
    if (errFd !== null) {
      try {
        closeSync(errFd)
      } catch {
        // ignore
      }
      errFd = null
    }
  }
  try {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      detached: options.detached,
      stdio: ['ignore', outFd ?? 'ignore', errFd ?? 'ignore']
    })
    return child as unknown as ManagedChild
  } finally {
    if (outFd !== null) {
      try {
        closeSync(outFd)
      } catch {
        // ignore
      }
    }
    if (errFd !== null) {
      try {
        closeSync(errFd)
      } catch {
        // ignore
      }
    }
  }
}

/** Signals the child's process group (so its lark-cli socket consumer exits too), else the child. */
export function signalBridgeChild(child: ManagedChild, signal: 'SIGTERM' | 'SIGKILL'): void {
  const pid = child.pid
  if (typeof pid === 'number' && pid > 0 && process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Not a process-group leader (or already gone); fall back to the direct pid below.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Already gone.
  }
}

export function createRealDeps(): SupervisorDeps {
  return {
    spawnChild: spawnBridgeChild,
    checkLaunchd,
    findBridgePids,
    signalChild: signalBridgeChild
  }
}
