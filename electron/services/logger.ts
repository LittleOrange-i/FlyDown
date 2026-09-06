/** 轻量分级日志：控制台 + 文件（2MB 轮转，保留 3 份） */
import { appendFileSync, existsSync, renameSync, statSync, mkdirSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'

type Level = 'debug' | 'info' | 'warn' | 'error'
const LEVELS: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 }

let minLevel: Level = 'info'
let logFile = ''

export function initLogger(dir: string, level: Level = 'info') {
  minLevel = level
  mkdirSync(dir, { recursive: true })
  logFile = join(dir, 'flydown.log')
}

export function setLogLevel(level: Level) {
  minLevel = level
}

function rotateIfNeeded() {
  try {
    if (existsSync(logFile) && statSync(logFile).size > 2 * 1024 * 1024) {
      const older = logFile + '.2'
      const old = logFile + '.1'
      if (existsSync(older)) renameSync(older, logFile + '.3')
      if (existsSync(old)) renameSync(old, older)
      renameSync(logFile, old)
    }
  } catch { /* rotate 失败不影响运行 */ }
}

function safeConsole(level: Level, text: string) {
  try {
    if (level === 'error') console.error(text)
    else if (level === 'warn') console.warn(text)
    else console.log(text)
  } catch {
    // GUI 模式下 stdout 可能是失效管道（EPIPE），忽略
  }
}

function log(level: Level, tag: string, ...args: unknown[]) {
  if (LEVELS[level] < LEVELS[minLevel]) return
  const line = args
    .map((a) => (a instanceof Error ? `${a.message}\n${a.stack ?? ''}` : typeof a === 'object' ? safeJson(a) : String(a)))
    .join(' ')
  const ts = new Date().toISOString()
  const text = `[${ts}] [${level.toUpperCase()}] [${tag}] ${line}`
  safeConsole(level, text)
  if (logFile) {
    try {
      rotateIfNeeded()
      appendFileSync(logFile, text + '\n')
    } catch { /* ignore */ }
  }
}

function safeJson(v: unknown): string {
  try { return JSON.stringify(v) } catch { return String(v) }
}

export interface Logger {
  debug: (...a: unknown[]) => void
  info: (...a: unknown[]) => void
  warn: (...a: unknown[]) => void
  error: (...a: unknown[]) => void
}

export function createLogger(tag: string): Logger {
  return {
    debug: (...a) => log('debug', tag, ...a),
    info: (...a) => log('info', tag, ...a),
    warn: (...a) => log('warn', tag, ...a),
    error: (...a) => log('error', tag, ...a)
  }
}

export const logger: Logger = createLogger('app')

export function ensureDir(p: string) {
  mkdirSync(dirname(p), { recursive: true })
}

export { resolve }
