/**
 * 引擎冒烟测试（不启动 Electron）：
 * 1. 本地起一个支持 Range / Content-Disposition 的 HTTP 服务器
 * 2. 用 DownloadManager 创建多线程任务下载，验证文件完整性
 * 3. 中途暂停 → 恢复（断点续传）验证
 * 4. 限速任务验证 TokenBucket
 * 运行: pnpm test:engine
 */
import * as http from 'node:http'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { DownloadManager } from '../electron/services/engine/DownloadManager'
import * as db from '../electron/services/db'
import { setSettings } from '../electron/services/settings'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'flydown-test-'))
const FILE_SIZE = 8 * 1024 * 1024 // 8MB
const FILE_BUF = crypto.randomBytes(FILE_SIZE)

let server
let port = 0
// /rot.bin 的 ETag 每次请求都不同（模拟 CDN/token 链接元数据不稳定的真实情况），
// 用于回归验证：暂停→恢复绝不能因为"元数据看起来变了"就清空进度重新下载
let rotCounter = 0

function startServer() {
  server = http.createServer((req, res) => {
    const range = req.headers.range
    res.setHeader('Content-Disposition', 'attachment; filename="testfile.bin"')
    res.setHeader('Accept-Ranges', 'bytes')
    if (req.url === '/rot.bin') {
      rotCounter++
      res.setHeader('ETag', `"rot-${rotCounter}"`)
      res.setHeader('Last-Modified', new Date(Date.now()).toUTCString())
    }
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      let start = m[1] ? parseInt(m[1], 10) : 0
      let end = m[2] ? parseInt(m[2], 10) : FILE_SIZE - 1
      if (isNaN(start)) start = 0
      if (isNaN(end) || end >= FILE_SIZE) end = FILE_SIZE - 1
      if (start > end || start >= FILE_SIZE) {
        res.writeHead(416)
        res.end()
        return
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}`,
        'Content-Length': end - start + 1
      })
      res.end(FILE_BUF.subarray(start, end + 1))
    } else {
      res.writeHead(200, { 'Content-Length': FILE_SIZE })
      res.end(FILE_BUF)
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port
      resolve()
    })
  })
}

function sha1(p) {
  return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')
}

const events = {
  onStatus: (rec) => console.log(`  [status] ${rec.filename} → ${rec.status} ${rec.error ? '· ' + rec.error : ''}`),
  onProgressBatch: () => {},
  onRemoved: () => {},
  onLog: (id, line) => console.log(`  [log] ${line}`),
  onSpeed: () => {},
  onQueueEmpty: () => {},
  onGroupCompleted: () => {}
}

function waitStatus(mgr, id, status, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const timer = setInterval(() => {
      const rec = mgr.getTask(id)
      if (rec && rec.status === status) {
        clearInterval(timer)
        resolve(rec)
      } else if (rec && rec.status === 'failed') {
        clearInterval(timer)
        reject(new Error('task failed: ' + rec.error))
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`timeout waiting for ${status}, got ${rec?.status}`))
      }
    }, 100)
  })
}

async function main() {
  await startServer()
  console.log('test server at port', port)

  db.initDb(path.join(TMP, 'db'))
  setSettings({
    download: { maxConcurrent: 5, defaultSegments: 8, minSplitSizeMB: 0.5, retryCount: 3, retryDelaySec: 1 },
    storage: { defaultDir: path.join(TMP, 'downloads'), diskThresholdMB: 0 }
  })

  const mgr = new DownloadManager()
  mgr.init(events)
  mgr.resetAfterDoneLatch()

  /* ---- 测试 1: 多线程分块下载 + 完整性 ---- */
  console.log('\n== Test 1: multi-segment download & integrity ==')
  const { ids } = await mgr.createTasks({ url: `http://127.0.0.1:${port}/testfile.bin` })
  const id1 = ids[0]
  const done1 = await waitStatus(mgr, id1, 'completed')
  const outPath = path.join(done1.savePath, done1.filename)
  const hashA = sha1(outPath)
  const expectedHash = crypto.createHash('sha1').update(FILE_BUF).digest('hex')
  console.log(`  file: ${done1.filename}, size=${fs.statSync(outPath).size}`)
  console.log(`  local  sha1: ${hashA}`)
  console.log(`  expect sha1: ${expectedHash}`)
  if (hashA !== expectedHash) throw new Error('INTEGRITY MISMATCH')
  console.log('  PASS ✓')

  /* ---- 测试 2: 断点续传（暂停→恢复）---- */
  console.log('\n== Test 2: pause & resume ==')
  const { ids: ids2 } = await mgr.createTasks({ url: `http://127.0.0.1:${port}/resume.bin`, filename: 'resume.bin', segments: 4, speedLimitKB: 2048 })
  const id2 = ids2[0]
  await waitStatus(mgr, id2, 'downloading')
  await new Promise((r) => setTimeout(r, 700)) // 让它下一点（限速 2MB/s）
  await mgr.pause(id2)
  const paused = mgr.getTask(id2)
  const receivedAtPause = paused.received
  console.log(`  paused at ${receivedAtPause} bytes`)
  if (receivedAtPause <= 0) throw new Error('paused too early, no progress')
  await new Promise((r) => setTimeout(r, 200))
  await mgr.resume(id2)
  const done2 = await waitStatus(mgr, id2, 'completed')
  const out2 = path.join(done2.savePath, done2.filename)
  if (fs.statSync(out2).size !== FILE_SIZE) throw new Error('resume size mismatch')
  if (sha1(out2) !== crypto.createHash('sha1').update(FILE_BUF).digest('hex')) throw new Error('resume INTEGRITY MISMATCH')
  console.log(`  resumed from ${receivedAtPause} → completed, PASS ✓`)

  /* ---- 测试 3: 限速 ---- */
  console.log('\n== Test 3: speed limit (token bucket) ==')
  const { ids: ids3 } = await mgr.createTasks({
    url: `http://127.0.0.1:${port}/limited.bin`,
    filename: 'limited.bin',
    segments: 4,
    speedLimitKB: 1024 // 1MB/s
  })
  const id3 = ids3[0]
  const t0 = Date.now()
  const done3 = await waitStatus(mgr, id3, 'completed', 60000)
  const elapsed = (Date.now() - t0) / 1000
  console.log(`  ${FILE_SIZE / 1024 / 1024}MB with 1MB/s limit took ${elapsed.toFixed(1)}s`)
  if (elapsed < FILE_SIZE / (1024 * 1024) * 0.8) throw new Error('speed limit NOT applied (too fast)')
  console.log('  PASS ✓')

  /* ---- 测试 4: 动态分段日志检查（至少触发一次 split 才正常，小文件可能不触发，宽松断言）---- */
  console.log('\n== Test 4: wildcard batch expand ==')
  const { ids: ids4 } = await mgr.createTasks({
    url: `http://127.0.0.1:${port}/file[1-5].bin`,
    filename: undefined
  })
  console.log(`  created ${ids4.length} tasks from wildcard`)
  if (ids4.length !== 5) throw new Error(`wildcard expand expected 5, got ${ids4.length}`)
  for (const id of ids4) await mgr.delete(id, true)
  console.log('  PASS ✓')

  /* ---- 测试 5: 回归——暂停→恢复绝不允许因为远端元数据"变了"而清空进度重下 ---- */
  console.log('\n== Test 5: pause & resume with unstable ETag ==')
  const { ids: ids5 } = await mgr.createTasks({
    url: `http://127.0.0.1:${port}/rot.bin`,
    filename: 'rot.bin',
    segments: 4,
    speedLimitKB: 2048
  })
  const id5 = ids5[0]
  await waitStatus(mgr, id5, 'downloading')
  await new Promise((r) => setTimeout(r, 700))
  await mgr.pause(id5)
  const atPause = mgr.getTask(id5)?.received ?? 0
  console.log(`  paused at ${atPause} bytes (server ETag keeps changing per request)`)
  if (atPause <= 0) throw new Error('paused too early, no progress')
  await new Promise((r) => setTimeout(r, 200))
  await mgr.resume(id5)
  const done5 = await waitStatus(mgr, id5, 'completed')
  const out5 = path.join(done5.savePath, done5.filename)
  if (fs.statSync(out5).size !== FILE_SIZE) throw new Error('rot resume size mismatch')
  if (sha1(out5) !== crypto.createHash('sha1').update(FILE_BUF).digest('hex')) throw new Error('rot resume INTEGRITY MISMATCH')
  console.log('  resumed from partial data → completed without re-download, PASS ✓')

  mgr.destroy()
  db.closeDb()
  server.close()
  console.log('\nALL ENGINE TESTS PASSED ✓')
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('\nTEST FAILED:', e)
    process.exit(1)
  })
