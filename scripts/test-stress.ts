/**
 * 临时压力测试：复现"大文件快结束时卡死"。
 * 服务器行为（模拟恶劣网络/CDN）：
 *  - 随机中途掐断连接（premature close）
 *  - 对前 90% 之后的 Range 随机僵死（收到请求后什么都不发，也不结束）
 *  - 随机返回 416
 * 看门狗：超过时限未完成 → 打印任务/worker/分块/活动句柄状态后退出
 * 运行: npx tsx scripts/test-stress.ts
 */
import * as http from 'node:http'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { DownloadManager } from '../electron/services/engine/DownloadManager'
import { HttpTask } from '../electron/services/engine/HttpTask'
import * as db from '../electron/services/db'
import { setSettings } from '../electron/services/settings'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'flydown-stress-'))
const FILE_SIZE = 96 * 1024 * 1024 // 96MB
const FILE_BUF = crypto.randomBytes(FILE_SIZE)
const EXPECT_HASH = crypto.createHash('sha1').update(FILE_BUF).digest('hex')

let server: http.Server
let port = 0
const stat = { aborts: 0, stalls: 0, e416: 0, reqs: 0 }
const stalledSockets = new Set<http.ServerResponse>()

function maybeEvil(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const m = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range || ''))
  const start = m ? parseInt(m[1], 10) : 0
  const nearEnd = start > FILE_SIZE * 0.6
  // 超过 60% 的请求一律僵死：验证引擎靠超时+重试优雅恢复/失败，而不是永久卡死
  if (nearEnd) {
    stat.stalls++
    stalledSockets.add(res) // 挂住，不发数据也不结束
    return true
  }
  const roll = Math.random()
  if (roll < 0.45) {
    stat.aborts++
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${Math.min(FILE_SIZE - 1, start + 1024 * 64)}/${FILE_SIZE}`,
      'Content-Length': 1024 * 64
    })
    res.write(FILE_BUF.subarray(start, start + 1024 * 32))
    setTimeout(() => res.destroy(), 30) // 发一半就断
    return true
  }
  if (nearEnd && roll < 0.9) {
    stat.e416++
    res.writeHead(416)
    res.end()
    return true
  }
  return false
}

function startServer() {
  server = http.createServer((req, res) => {
    stat.reqs++
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('ETag', '"stress-etag-1"')
    const range = req.headers.range
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      let start = m && m[1] ? parseInt(m[1], 10) : 0
      let end = m && m[2] ? parseInt(m[2], 10) : FILE_SIZE - 1
      if (isNaN(start)) start = 0
      if (isNaN(end) || end >= FILE_SIZE) end = FILE_SIZE - 1
      if (start > end || start >= FILE_SIZE) {
        res.writeHead(416)
        res.end()
        return
      }
      if (maybeEvil(req, res)) return
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}`,
        'Content-Length': end - start + 1
      })
      // 分批写，给引擎中途出错的机会
      let pos = start
      const timer = setInterval(() => {
        if (pos > end) {
          clearInterval(timer)
          res.end()
          return
        }
        const n = Math.min(256 * 1024, end - pos + 1)
        res.write(FILE_BUF.subarray(pos, pos + n))
        pos += n
      }, 5)
      res.on('close', () => clearInterval(timer))
    } else {
      res.writeHead(200, { 'Content-Length': FILE_SIZE })
      res.end(FILE_BUF)
    }
  })
  return new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as { port: number }).port
      resolve()
    })
  })
}

const events = {
  onStatus: (rec: { filename: string; status: string; error: string }) =>
    console.log(`  [status] ${rec.filename} → ${rec.status} ${rec.error ? '· ' + rec.error : ''}`),
  onProgressBatch: () => {},
  onRemoved: () => {},
  onLog: (_id: string, line: string) => console.log(`  [log] ${line}`),
  onSpeed: () => {},
  onQueueEmpty: () => {},
  onGroupCompleted: () => {}
}

function dumpState(mgr: DownloadManager | null, tag: string) {
  console.log(`\n========== 看门狗触发: ${tag} ==========`)
  console.log('server stats:', stat, 'still-stalled responses:', stalledSockets.size)
  try {
    for (const id of mgr?.taskIds() ?? []) {
      const t = mgr!.getTask(id)!
      const ht = (mgr as unknown as { tasks: Map<string, HttpTask> }).tasks.get(id)
      console.log(`\ntask ${t.filename} status=${t.status} received=${t.received}/${t.totalSize} error=${t.error}`)
      if (!ht) continue
      const segs = (ht as unknown as { segs: Array<{ idx: number; start: number; end: number; downloaded: number; worker: number }> }).segs
      const workers = (ht as unknown as { workers: Array<{ id: number; hasExited: boolean }> }).workers
      console.log(`  workers: ${workers.map((w) => `#${w.id}${w.hasExited ? '(exited)' : '(RUNNING)'}`).join(' ')}`)
      for (const s of segs) {
        const size = s.end < 0 ? -1 : s.end - s.start + 1
        const rem = s.end < 0 ? -1 : size - s.downloaded
        if (rem !== 0) console.log(`  seg#${s.idx} [${s.start}-${s.end}] downloaded=${s.downloaded}/${size} remaining=${rem} worker=${s.worker}`)
      }
    }
  } catch (e) {
    console.log('dump task state failed:', e)
  }
  const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? []
  const kinds: Record<string, number> = {}
  for (const h of handles) {
    const k = (h as { constructor?: { name: string } }).constructor?.name ?? typeof h
    kinds[k] = (kinds[k] ?? 0) + 1
  }
  console.log('active handles:', JSON.stringify(kinds))
  process.exit(2)
}

async function waitCompleted(mgr: DownloadManager, id: string, timeoutMs: number): Promise<void> {
  const t0 = Date.now()
  for (;;) {
    const rec = mgr.getTask(id)
    if (rec?.status === 'completed') return
    if (rec?.status === 'failed') throw new Error('task failed: ' + rec.error)
    if (Date.now() - t0 > timeoutMs) dumpState(mgr, `等待完成超时 ${timeoutMs}ms`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

async function main() {
  // 看门狗：整个测试超过 180s 直接判卡死并输出状态
  const watchdog = setTimeout(() => dumpState(null as unknown as DownloadManager, '全局 180s 超时'), 180_000)
  watchdog.unref()

  await startServer()
  console.log('evil test server at port', port, 'file size', FILE_SIZE)

  db.initDb(path.join(TMP, 'db'))
  setSettings({
    download: {
      maxConcurrent: 3, defaultSegments: 8, maxSegments: 64, minSplitSizeMB: 1,
      timeoutSec: 5, retryCount: 5, retryDelaySec: 1,
      userAgent: 'stress-test', globalLimitKB: 0
    },
    storage: { defaultDir: path.join(TMP, 'downloads'), diskThresholdMB: 0 }
  })

  const mgr = new DownloadManager()
  mgr.init(events)

  console.log('\n== 压力测试: 恶劣服务器 + 大文件 + 多分段 ==')
  const { ids } = await mgr.createTasks({
    url: `http://127.0.0.1:${port}/stress.bin`,
    filename: 'stress.bin',
    segments: 8
  })
  await waitCompleted(mgr, ids[0], 150_000)

  const rec = mgr.getTask(ids[0])!
  const out = path.join(rec.savePath, rec.filename)
  const got = crypto.createHash('sha1').update(fs.readFileSync(out)).digest('hex')
  console.log(`\n完成: size=${fs.statSync(out).size}, server stats=`, stat)
  if (got !== EXPECT_HASH) {
    console.error('完整性校验失败! 文件内容与源不一致（数据损坏）')
    process.exit(3)
  }
  console.log('完整性校验通过 ✓')

  // 删除任务（不保留文件）：验证后台清理不卡住、文件真的被删掉
  console.log('\n== 删除任务(不保留文件) ==')
  await mgr.delete(ids[0], false)
  await new Promise((r) => setTimeout(r, 2000))
  const partGone = !fs.existsSync(out) && !fs.existsSync(out + '.part')
  console.log(partGone ? '文件已清理 ✓' : '!! 文件残留: ' + out + ' / .part')
  if (!partGone) process.exit(4)

  mgr.destroy()
  db.closeDb()
  server.close()
  // 给僵死的 socket 一点时间退出，然后强制结束
  setTimeout(() => process.exit(0), 500).unref()
}

main().catch((e) => {
  console.error('\nTEST FAILED:', e)
  process.exit(1)
})
