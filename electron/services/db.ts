/** better-sqlite3 数据层：任务 / 分块 / 设置 / 媒体嗅探记录 */
import Database from 'better-sqlite3'
import type { CategoryKey, MediaItem, TaskKind, TaskRecord, TaskStatus } from '../shared/types'
import { createLogger } from './logger'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const log = createLogger('db')

let db: Database.Database | null = null

/** 安全补列：仅当列不存在时 ALTER TABLE，兼容老版本数据库 */
function ensureColumn(col: string, def: string): void {
  if (!db) return
  try {
    const info = db.pragma('table_info(tasks)') as Array<{ name: string }>
    if (!info.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${def}`)
      log.info(`db migrated: added column ${col}`)
    }
  } catch (e) {
    log.warn(`ensureColumn ${col} failed:`, e)
  }
}

export function initDb(userDataDir: string) {
  mkdirSync(userDataDir, { recursive: true })
  const file = join(userDataDir, 'flydown.db')
  db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'http',
      url TEXT NOT NULL,
      final_url TEXT,
      filename TEXT NOT NULL,
      save_path TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'other',
      status TEXT NOT NULL,
      total_size INTEGER NOT NULL DEFAULT -1,
      received INTEGER NOT NULL DEFAULT 0,
      segment_count INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 1,
      speed_limit_kb INTEGER NOT NULL DEFAULT 0,
      ua TEXT DEFAULT '',
      referer TEXT DEFAULT '',
      cookies TEXT DEFAULT '',
      auth_header TEXT DEFAULT '',
      etag TEXT DEFAULT '',
      last_modified TEXT DEFAULT '',
      error TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      completed_at INTEGER DEFAULT 0,
      user_named INTEGER DEFAULT 0,
      group_id TEXT,
      group_name TEXT
    );
    CREATE TABLE IF NOT EXISTS segments (
      task_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      start INTEGER NOT NULL,
      end INTEGER NOT NULL,
      downloaded INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, idx)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_items (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      page_url TEXT NOT NULL,
      filename TEXT NOT NULL,
      media_type TEXT NOT NULL,
      size INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `)
  log.info('db opened:', file)

  // 旧库兼容：补建分组字段（group_id / group_name），必须在建分组索引之前执行，
  // 否则 CREATE INDEX ON tasks(group_id) 会在缺列的老数据库上直接报错。
  ensureColumn('group_id', 'TEXT')
  ensureColumn('group_name', 'TEXT')
  ensureColumn('auth_header', "TEXT DEFAULT ''")

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_id);
  `)

  // 旧版本站点抓取（魔搭 / HF 镜像）批量下载未显式指定分类，历史记录被按扩展名猜成了 other。
  // group_id 仅由这两个站点的批量下载写入，启动时一次性纠正为大模型分类（幂等）。
  try {
    const fixed = db.prepare(`UPDATE tasks SET category = 'model' WHERE group_id IS NOT NULL AND category <> 'model'`).run()
    if (fixed.changes > 0) log.info(`db migrated: ${fixed.changes} grouped tasks -> model category`)
  } catch (e) {
    log.warn('migrate model category failed:', e)
  }
}

export function closeDb() {
  try { db?.close() } catch { /* ignore */ }
  db = null
}

function now() { return Date.now() }

/* ---------------- Task CRUD ---------------- */

interface TaskRow {
  id: string; kind: TaskKind; url: string; final_url: string | null; filename: string
  save_path: string; category: CategoryKey; status: TaskStatus
  total_size: number; received: number; segment_count: number; priority: number
  speed_limit_kb: number; ua: string; referer: string; cookies: string; auth_header: string
  etag: string; last_modified: string;   error: string; created_at: number; completed_at: number
  user_named: number; group_id: string | null; group_name: string | null
}

function rowToRecord(r: TaskRow): TaskRecord {
  const savePath = r.save_path
  return {
    id: r.id,
    kind: r.kind,
    url: r.url,
    finalUrl: r.final_url ?? undefined,
    filename: r.filename,
    savePath,
    filePath: join(savePath, r.filename),
    category: r.category,
    status: r.status,
    totalSize: r.total_size,
    received: r.received,
    segmentCount: r.segment_count,
    priority: (r.priority === 0 || r.priority === 2 ? r.priority : 1) as TaskRecord['priority'],
    speedLimitKB: r.speed_limit_kb,
    ua: r.ua,
    referer: r.referer,
    cookies: r.cookies,
    authHeader: r.auth_header,
    etag: r.etag,
    lastModified: r.last_modified,
    error: r.error,
    createdAt: r.created_at,
    completedAt: r.completed_at,
    userNamed: !!r.user_named,
    groupId: r.group_id ?? undefined,
    groupName: r.group_name ?? undefined
  }
}

export function insertTask(rec: Omit<TaskRecord, 'filePath'>): void {
  db!.prepare(`
    INSERT INTO tasks (id, kind, url, final_url, filename, save_path, category, status, total_size,
      received, segment_count, priority, speed_limit_kb, ua, referer, cookies, auth_header, etag, last_modified,
      error, created_at, completed_at, user_named, group_id, group_name)
    VALUES (@id, @kind, @url, @finalUrl, @filename, @savePath, @category, @status, @totalSize,
      @received, @segmentCount, @priority, @speedLimitKB, @ua, @referer, @cookies, @authHeader, @etag, @lastModified,
      @error, @createdAt, @completedAt, @userNamed, @groupId, @groupName)
  `).run({
    ...rec,
    finalUrl: rec.finalUrl ?? null,
    completedAt: rec.completedAt || 0,
    error: rec.error ?? '',
    authHeader: rec.authHeader ?? '',
    etag: rec.etag ?? '',
    lastModified: rec.lastModified ?? '',
    userNamed: rec.userNamed ? 1 : 0,
    groupId: rec.groupId ?? null,
    groupName: rec.groupName ?? null
  } as never)
}

export function updateTaskFields(id: string, patch: Partial<TaskRecord>): void {
  const map: Record<string, string> = {
    kind: 'kind', url: 'url', finalUrl: 'final_url', filename: 'filename', savePath: 'save_path',
    category: 'category', status: 'status', totalSize: 'total_size', received: 'received',
    segmentCount: 'segment_count', priority: 'priority', speedLimitKB: 'speed_limit_kb',
    ua: 'ua', referer: 'referer', cookies: 'cookies', authHeader: 'auth_header', etag: 'etag', lastModified: 'last_modified',
    error: 'error', completedAt: 'completed_at', userNamed: 'user_named',
    groupId: 'group_id', groupName: 'group_name'
  }
  const sets: string[] = []
  const params: Record<string, unknown> = { id }
  for (const [k, col] of Object.entries(map)) {
    if (k in patch) {
      sets.push(`${col} = @${k}`)
      params[k] = patch[k as keyof TaskRecord]
    }
  }
  if (!sets.length) return
  db!.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = @id`).run(params as never)
}

export function getTask(id: string): TaskRecord | null {
  const r = db!.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined
  return r ? rowToRecord(r) : null
}

export function getTasks(): TaskRecord[] {
  const rows = db!.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all() as TaskRow[]
  return rows.map(rowToRecord)
}

export function deleteTaskRow(id: string): void {
  db!.prepare('DELETE FROM tasks WHERE id = ?').run(id)
  db!.prepare('DELETE FROM segments WHERE task_id = ?').run(id)
}

/** 应用启动时：将中断的任务置为 paused，等待用户恢复（或自动恢复策略） */
export function resetDownloadingToPaused(): void {
  db!.prepare("UPDATE tasks SET status = 'paused' WHERE status IN ('downloading','probing')").run()
}

/* ---------------- Segments ---------------- */

export interface SegmentRow { task_id: string; idx: number; start: number; end: number; downloaded: number }

export function insertSegments(taskId: string, segs: Array<{ idx: number; start: number; end: number; downloaded: number }>): void {
  const stmt = db!.prepare('INSERT OR REPLACE INTO segments (task_id, idx, start, end, downloaded) VALUES (?,?,?,?,?)')
  const tx = db!.transaction((rows: typeof segs) => {
    for (const s of rows) stmt.run(taskId, s.idx, s.start, s.end, s.downloaded)
  })
  tx(segs)
}

export function updateSegment(taskId: string, idx: number, start: number, end: number, downloaded: number): void {
  db!.prepare('UPDATE segments SET start = ?, end = ?, downloaded = ? WHERE task_id = ? AND idx = ?')
    .run(start, end, downloaded, taskId, idx)
}

export function updateSegmentRange(taskId: string, idx: number, start: number, end: number): void {
  db!.prepare('UPDATE segments SET start = ?, end = ? WHERE task_id = ? AND idx = ?').run(start, end, taskId, idx)
}

export function getSegments(taskId: string): SegmentRow[] {
  return db!.prepare('SELECT * FROM segments WHERE task_id = ? ORDER BY idx').all(taskId) as SegmentRow[]
}

export function clearSegments(taskId: string): void {
  db!.prepare('DELETE FROM segments WHERE task_id = ?').run(taskId)
}

/* ---------------- Settings KV ---------------- */

export function kvGet(key: string): string | null {
  const r = db!.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return r ? r.value : null
}

export function kvSet(key: string, value: string): void {
  db!.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value)
}

/* ---------------- Media Items ---------------- */

export function insertMedia(item: Omit<MediaItem, 'createdAt'>): void {
  db!.prepare(`
    INSERT OR REPLACE INTO media_items (id, url, page_url, filename, media_type, size, created_at)
    VALUES (@id, @url, @pageUrl, @filename, @mediaType, @size, ${now()})
  `).run(item as never)
}

export function listMedia(): MediaItem[] {
  return db!.prepare('SELECT * FROM media_items ORDER BY created_at DESC LIMIT 500').all().map((r) => {
    const x = r as { id: string; url: string; page_url: string; filename: string; media_type: MediaItem['mediaType']; size: number; created_at: number }
    return { id: x.id, url: x.url, pageUrl: x.page_url, filename: x.filename, mediaType: x.media_type, size: x.size, createdAt: x.created_at }
  })
}

export function clearMedia(): void {
  db!.prepare('DELETE FROM media_items').run()
}
