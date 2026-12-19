// Minimal ambient declarations for the Node built-ins this worker uses. The plugin ships no
// node_modules and Orca's typings bundle no Node types, so this keeps `tsc -p .` self-contained.

interface Buffer extends Uint8Array {
  toString(encoding?: string): string
  subarray(start?: number, end?: number): Buffer
}

declare const Buffer: {
  allocUnsafe(size: number): Buffer
  alloc(size: number, fill?: number): Buffer
  from(data: string | Uint8Array | number[], encoding?: string): Buffer
}

declare const process: {
  readonly platform: string
  readonly pid: number
  readonly env: Record<string, string | undefined>
  getuid?: () => number
  kill(pid: number, signal?: string): boolean
}

declare module 'node:path' {
  export function join(...parts: string[]): string
  export function dirname(p: string): string
  export function basename(p: string): string
}

declare module 'node:os' {
  export function tmpdir(): string
  export function homedir(): string
}

declare module 'node:fs' {
  export interface Stats {
    isFile(): boolean
    isDirectory(): boolean
    size: number
    mtimeMs: number
  }
  export interface FileHandle {
    read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null
    ): Promise<{ bytesRead: number; buffer: Uint8Array }>
    close(): Promise<void>
  }
  export const promises: {
    stat(path: string): Promise<Stats>
    open(path: string, flags: string): Promise<FileHandle>
    readFile(path: string, encoding: 'utf8'): Promise<string>
    readFile(path: string): Promise<Buffer>
    readdir(path: string): Promise<string[]>
    writeFile(path: string, data: string | Uint8Array, encoding?: string): Promise<void>
    appendFile(path: string, data: string, encoding?: string): Promise<void>
    mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
    mkdtemp(prefix: string): Promise<string>
    rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
    chmod(path: string, mode: number): Promise<void>
  }
  export function openSync(path: string, flags: string): number
  export function closeSync(fd: number): void
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    timeout?: number
    env?: Record<string, string>
    maxBuffer?: number
    encoding?: string
  }
  export function execFile(
    command: string,
    args: string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): void
  export interface SpawnOptions {
    cwd?: string
    env?: Record<string, string>
    detached?: boolean
    stdio?: Array<string | number>
  }
  export interface ChildProcess {
    pid?: number
    on(event: string, listener: (...args: any[]) => void): unknown
    once(event: string, listener: (...args: any[]) => void): unknown
    kill(signal?: string): boolean
  }
  export function spawn(command: string, args: string[], options: SpawnOptions): ChildProcess
}
