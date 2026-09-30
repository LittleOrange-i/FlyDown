# FlyDown 代码审计报告

> **修复状态（2026-09-30 更新）**：本报告中的全部问题已修复并验证，详见文末[附录：修复记录](#附录修复记录)。

- **审计日期**：2026-09-30
- **审计对象**：`main` 分支 `73b2d88`（优化下载结构-魔搭社区）
- **审计范围**：Electron 主进程（`electron/`，约 5400 行 TS）、渲染进程（`src/`，Vue 3 + Pinia）、浏览器扩展（`extension/`）、构建配置（`electron-builder.yml` / `electron.vite.config.ts`）
- **审计方法**：全量人工代码走读（下载引擎逐行核对生命周期与并发路径），配合 grep 交叉验证调用链；`node_modules` 未安装，未执行 typecheck / 运行时验证
- **行号基准**：当前工作区源码（`out/`、`dist/` 为构建产物，不在审计范围）

---

## 一、风险摘要

共发现 **4 个高危、10 个中危、13 个低危/建议** 问题。整体评价：代码质量高于同类项目平均水平，大量历史坑（EPIPE 递归、动态分段越界写、同会话续传误判、ftruncate 卡死等）已被显式修复并有注释沉淀；但 **FTP 任务生命周期存在断链、HLS 解密丢数据、"重新下载"功能被 abandoned 标记破坏** 这三个核心路径上的缺陷是确定性复现的功能性 bug，建议优先修复。

| 编号 | 级别 | 模块 | 问题 |
| --- | --- | --- | --- |
| H1 | 高 | HTTP 引擎 | "重新下载"后任务永久卡死在"下载中"（abandoned 标记未重置） |
| H2 | 高 | FTP 引擎 | `finalize()` 从未被调用，FTP 任务永远不进入完成态 |
| H3 | 高 | 调度 | "全部完成后关机/退出"缺少"发生过下载"守卫，启动即关机/暂停全部即关机 |
| H4 | 高 | HLS 引擎 | AES-128 解密只调 `update()` 不调 `final()`，每个分片丢失末尾 16 字节 |
| M1 | 中 | FTP 引擎 | 续传时 `.part` 丢失 → 文件空洞（数据损坏） |
| M2 | 中 | FTP 引擎 | 服务器 SIZE 返回 -1 时产生 `end=-2` 的非法分段，0 字节假完成 |
| M3 | 中 | FTP 引擎 | 多连接每条都下载到文件尾，总流量 ≈ n/2 倍 |
| M4 | 中 | FTP 引擎 | 文件名覆盖不检查 userNamed；finalize 无重名去重，静默覆盖已有文件 |
| M5 | 中 | 任务创建 | 不同 URL 同名文件并发下载共用同一 `.part`，数据交叉污染 |
| M6 | 中 | 浏览器接管 | "确认"模式下先取消浏览器下载，用户点"忽略"后文件丢失 |
| M7 | 中 | IPC/设置 | 修改全局快捷键不生效（`registerHotkey` 注入后从未调用） |
| M8 | 中 | HLS 引擎 | 无断点续传，暂停/恢复即从头重下 |
| M9 | 中 | 魔搭服务 | `msFetch` 无超时，接口挂起时 UI 永久转圈 |
| M10 | 中 | 系统集成 | 关机确认靠点击通知触发，与"60 秒后关机"文案不符，不点则永不执行 |
| L1–L13 | 低 | 多处 | 竞态、死代码、边界处理等，见第三节 |

---

## 二、高危问题

### H1. "重新下载"后 HTTP 任务永久卡死在"下载中"

**位置**
- `electron/services/engine/DownloadManager.ts:421`（restart 调用 `t.removeFile()`）
- `electron/services/engine/HttpTask.ts:971-976`（`removeFile()` 设置 `this.abandoned = true`）
- `electron/services/engine/HttpTask.ts:150-154`（`resetInternal()` 未重置 `abandoned`）
- `electron/services/engine/HttpTask.ts:866-872`（`finalize()` 见 abandoned 直接返回）

**描述**：任务右键"重新下载"（`task:restart`）的流程是：

```ts
// DownloadManager.restart()
if (t.isRunning()) await t.pause()
t.removeFile()          // ← HttpTask.removeFile() 内部: this.abandoned = true
...
;(t as { resetInternal?: () => void }).resetInternal?.()   // 不重置 abandoned
```

`abandoned` 标记本意是"任务已删除，finalize 放弃落盘以避免与后台删除竞态"。但 restart 复用了 `removeFile()` 清理 `.part`，且没有任何路径把 `abandoned` 置回 `false`。重新下载完成、所有 worker 退出后：

```ts
// HttpTask.finalize()
if (this.abandoned) {
  this.running = false
  this.closeFd()
  void this.rmFile(this.partPath())   // 把刚下载完的 .part 删掉
  return                              // 不 setStatus('completed')
}
```

**影响**（确定性复现）：任意 HTTP 任务右键"重新下载"→ 进度跑到 100% → `.part` 被删除 → 任务永远停留在"下载中"状态（速度 0），既不完成也不失败；`activeCount` 永远 > 0，连带 `maybeAfterDone` / 队列调度补位全部被卡住。同时用户数据（下载完的 `.part`）被销毁。

**修复建议**：`HttpTask.resetInternal()` 中加 `this.abandoned = false`；或 restart 改用"只删 `.part` 不打废弃标记"的独立方法。另外建议 finalize 的 abandoned 分支也补一个终态兜底（理论上删除流程会先摘除任务，但防御性设置 `canceled` 更稳）。

---

### H2. FTP 任务永远不会进入"已完成"状态

**位置**
- `electron/services/engine/FtpTask.ts:191-201`（`openAndRun()` 尾部）
- `electron/services/engine/FtpTask.ts:290-298`（`finalize()` 定义，全项目无调用点，已 grep 确认）

**描述**：

```ts
private async openAndRun(st: AppSettings) {
  ...
  const jobs = this.segs.filter((s) => segRemaining(s) > 0).map((s) => this.runSegment(s, st))
  await Promise.all(jobs)   // ← 结束后直接返回，没有任何收尾
}
```

`finalize()` 写好了（关 fd、改名、置 completed）但从未被调用。所有分块下载完后 `start()` 正常返回，任务状态停留在 `downloading`。

**影响**（确定性复现）：任何 FTP 任务下载完成后 UI 永远显示"下载中"（速度 0、进度 100%）；文件已改名?——不，连改名都不会发生，`.part` 永远不落地为正式文件。同时 `activeCount` 无法归零，"全部完成后"动作（`maybeAfterDone`）永远不触发。

**修复建议**：`openAndRun()` 末尾补充：

```ts
await Promise.all(jobs)
if (!this.running) return            // 暂停/失败场景交回调用方
if (this.received 校验通过) await this.finalize()
else this.fail(new Error('FTP 传输提前结束'))
```

---

### H3. "全部任务完成后"动作缺少"发生过下载"守卫

**位置**
- `electron/services/engine/DownloadManager.ts:108-118`（`maybeAfterDone()`）
- `electron/services/engine/main.ts:86-99`（`onQueueEmpty` 执行关机/睡眠/退出）

**描述**：`maybeAfterDone()` 的注释明确写着 *"只有'手动没有排队任务'且**发生过下载**才算"*，但代码里没有任何"发生过下载"的判断：

```ts
private maybeAfterDone(active: number) {
  if (active > 0 || this.afterDoneLatch) return
  const action = st.afterDone.action
  if (action === 'none') return
  const hasWaiting = ... if (hasWaiting) return
  this.afterDoneLatch = true
  this.events?.onQueueEmpty()          // ← 直接执行关机/退出
}
```

该函数在 `tick()` 里每秒执行一次，判定条件只有"当前无活跃任务且无等待任务"。

**影响**（两个现实场景，`afterDone` 设为 shutdown/sleep/quit 的用户必现）：
1. **启动即触发**：应用启动时 `resetDownloadingToPaused()` 把中断任务置为 paused → 1 秒后第一个 tick 满足条件 → 直接执行关机/退出。设置了"完成后关机"的用户下次开机打开 FlyDown，系统 60 秒后关机（`confirm=false` 时甚至无确认）。
2. **暂停全部即触发**：用户点托盘/工具栏"暂停全部"→ active=0 → 立即关机。

**修复建议**：增加会话级标记（例如任一任务进入 `downloading` 时置位 `hasDownloadedThisSession`），`maybeAfterDone` 里校验。`resetAfterDoneLatch()`（`DownloadManager.ts:120`）目前是死代码，说明该守卫本打算做但没做完——顺带把它接到新任务入队/恢复处。

---

### H4. HLS AES-128 解密丢失每个分片末尾 16 字节

**位置**：`electron/services/engine/HlsTask.ts:291`

```ts
if (keyBuf && playlist.key) {
  const iv = playlist.key.iv ?? Buffer.from(segs[i].seq.toString(16).padStart(32, '0'), 'hex')
  data = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv).update(data)
}
```

**描述**：标准 HLS 的 AES-128 分片使用 PKCS7 填充。Node 的 decipher 在默认 autoPadding 下，`update()` 会扣留最后一个 16 字节块（等 `final()` 去填充时输出），而这里从未调用 `final()`。结果是**每个加密分片丢失末尾 16 字节，且填充从未剥离**。

**影响**：所有 AES-128 加密的 m3u8 下载产物损坏——TS 包 188 字节对齐被破坏，表现为花屏、马赛克、部分播放器直接无法解码。未加密的 HLS 不受影响，因此问题隐蔽。

**修复建议**：

```ts
const d = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv)
data = Buffer.concat([d.update(data), d.final()])
```

对个别分片 padding 非法（`final()` 抛错）的情况，catch 后退化为 `setAutoPadding(false)` + 手动按末字节剥离填充。

---

## 三、中危问题

### M1. FTP 续传时 `.part` 丢失 → 文件出现永久空洞

**位置**：`electron/services/engine/FtpTask.ts:194`

```ts
this.fd = fs.openSync(partPath, this.record.received > 0 && fs.existsSync(partPath) ? 'r+' : 'w')
```

`received > 0` 但 `.part` 不存在（被用户/清理工具删除）时打开 `'w'` 截断文件，但各分段的 `downloaded` 保留，后续写盘发生在原偏移处——`.part` 前半段全部是 0 填充的空洞，finalize 后改名成正式文件，**数据损坏且无任何告警**。

`HttpTask.openFileAndSpawn()`（`HttpTask.ts:449-459`）已修复过同类问题（检测到 `.part` 丢失就把所有分段进度归零重下），FtpTask 漏掉了同样的防护。

**修复建议**：与 HttpTask 对齐——`received > 0 && !existsSync(partPath)` 时把所有 `seg.downloaded = 0`、`received = 0` 并落库。

### M2. FTP 服务器不支持 SIZE（返回 -1）→ 非法分段 + 假完成

**位置**：`electron/services/engine/FtpTask.ts:145-159, 167-181, 199`

`client.size()` 失败时返回 -1，代码未检查直接 `initSegments(n, -1)`：

```ts
const base = Math.floor(-1 / 1)          // -1
const end = start + size - 1             // end = -2 的分段
```

`segRemaining()` 对 `end < 0` 一律返回 -1，`openAndRun` 的过滤条件 `segRemaining(s) > 0` 不成立 → 不发起任何下载。叠加 H2，任务永远卡"下载中"（0 字节）；若先修了 H2，则会变成 0 字节"已完成"。

**修复建议**：`size <= 0` 时走单流流式下载（无 REST offset，读到连接结束），像 HttpTask 的未知大小分支（`end = -1`）那样处理。

### M3. FTP 多连接每条都传输到文件尾，总流量 ≈ n/2 倍

**位置**：`electron/services/engine/FtpTask.ts:222`

`client.downloadTo(writer, path, offset)` 只有起始偏移没有结束偏移（basic-ftp API 限制），每条连接从各自分段起点一直传输到 EOF；`makeRangeWriter` 写满 `range` 后只是丢弃后续数据（`cb()` 空转），数据连接并不中断。

**影响**：8 连接下载一个文件实际传输 ≈ 4.5× 文件大小的流量，慢速/计费/限流服务器上代价显著，还会挤占自己的并发带宽。

**修复建议**：writer 收满后主动 `client.close()`（或对数据连接 abort）提前结束传输；或在探测阶段发现不支持"范围上限"就退化为单连接。

### M4. FTP 文件名处理：覆盖 `userNamed` + finalize 无重名去重

**位置**：`electron/services/engine/FtpTask.ts:147-151, 293`

1. 探测阶段 `if (m && this.record.received === 0)` 无条件用 URL basename 覆盖 `filename`——用户在新建任务里手动指定的名字被丢弃（HttpTask 有 `!this.record.userNamed` 判断，FtpTask 没有），且未过 `sanitizeFilename`。
2. `finalize()` 直接 `fsRename(partPath, this.record.filePath)`，没有 HttpTask 那样的 `dedupeFilename()`——**目标目录已有同名文件时静默覆盖**。

**修复建议**：加 `userNamed` 判断；finalize 改名前套 `dedupeFilename`。

### M5. 同名文件并发下载共用同一 `.part`，数据交叉污染

**位置**：`electron/services/engine/DownloadManager.ts:226-232`（创建任务仅按 URL 去重，不检查 `filePath` 冲突）

两个不同 URL、相同文件名、相同保存目录的任务（例如两个站点都叫 `index.html` / `data.zip`）同时下载时：

- 两个任务对同一个 `xxx.part` 都执行 `openSync('w')`（Node 在 Windows 上默认共享写打开，第二次打开会截断第一个任务已写数据）；
- 双方按各自分段偏移交替写同一文件 → 内容互相覆盖；
- 先完成的任务 finalize 改名 `.part` 时另一个还持有句柄（Windows rename 报 EPERM）→ 重试 5 次后"99% 报错"。

`dedupeFilename` 只发生在 finalize 产物命名阶段，无法避免写入期污染。

**修复建议**：`createTasks()` 里若 `join(saveDir, filename)` 已被其它未完成任务占用，自动加序号（`name (1).zip`）再入库。

### M6. 浏览器接管"确认"模式：点"忽略"后下载丢失

**位置**：`extension/background.js:184-211`、`electron/services/wsServer.ts:124-130`、`src/components/AskDialogs.vue:19-28`

扩展在 `onDownloadCreated` 里**先取消浏览器原生下载再发 TAKEOVER**，这一步不区分 auto/ask 模式。ask 模式下主进程只弹确认框；用户点"忽略"（`takeoverAsk = null`）后，既没有 FlyDown 任务、浏览器下载也已被取消——**该文件彻底丢失**，用户只能回网页重新点下载。

**修复建议**：ask 模式下扩展不要先 `chrome.downloads.cancel()`，改为发送"预询问"消息，主进程弹窗确认后再由扩展取消原生下载并建任务（需要扩展侧增加一条双向指令）；退而求其次，"忽略"时通知用户浏览器下载已被取消。

### M7. 修改全局快捷键不生效

**位置**：`electron/services/ipc.ts:28`（`IpcDeps` 声明了 `registerHotkey` 但整个文件从未调用）、`electron/services/ipc.ts:226-240`（`applySettingsPatch` 未处理 `system.globalHotkey`）

主进程只在启动时注册一次全局快捷键（`main.ts:165`）。设置页改快捷键只是保存了配置，实际热键不变，重启应用才生效。

**修复建议**：`applySettingsPatch` 中加 `if (patch.system?.globalHotkey !== undefined) deps.registerHotkey()`（依赖已注入，只差调用）。

### M8. HLS 任务没有断点续传，暂停/恢复即从头重下

**位置**：`electron/services/engine/HlsTask.ts:227-252`（每次 `start()` 重新拉清单并以 `'w'` 截断 `.part`，`resetInternal()` 清零进度）

HLS 暂停后恢复会丢弃全部已完成分片重新下载。对动辄几 GB 的长视频，一次暂停代价极高。README 标注了"HLS 首版合并为 .ts"，但用户对"暂停 → 恢复 → 进度归零"是零预期的。

**修复建议**：以分片为粒度做断点（已下载分片数落库，恢复时跳过前 n 片，追加写入 `.part`）；短期内至少在暂停 HLS 任务时给出"恢复将重新下载"的提示。

### M9. 魔搭 API 请求无超时

**位置**：`electron/services/modelscope.ts:39-68`（`msFetch` 的 `fetch` 未传超时 signal）

主进程 `ms:search` / `ms:files` / `ms:facets` / `ms:orgs` 都是裸 `fetch`。魔搭接口偶发挂起（README 自述冷启动就要 ~6s）时，IPC invoke 无限期挂起，UI 永久转圈，也没有缓存兜底。

**修复建议**：`signal: AbortSignal.timeout(15_000)`（与 opts.signal 组合），失败走现有 catch 提示。

### M10. 关机/睡眠确认交互与文案不符

**位置**：`electron/main.ts:92-97`

`confirm=true` 时执行路径是"弹系统通知 → 用户点击通知 → 才调用 `systemShutdown()`"。文案却说"系统将在 60 秒后关机（shutdown /a 可取消）"：用户不点通知就**永远不会关机**（也不存在 60 秒计时），点了才立即关机且没有缓冲。睡眠同理。

**修复建议**：确认改为对话框（渲染层 `dialog`）或改成"通知只是提醒，60 秒后自动执行 + 再次通知可取消"的定时器实现，与文案对齐。

---

## 四、低危问题与建议

| 编号 | 位置 | 问题与建议 |
| --- | --- | --- |
| L1 | `HttpTask.ts:831-861` | `convertToSingleStream` 与 `pause()` 竞态：暂停发生在退化转换期间时，`:854` 的 `this.running = true` 覆盖暂停，新 worker 因 `abortAll` 立即退出，`resume → start()` 又因 `running === true`（`:221`）直接 return → 任务永久卡"等待中"。建议转换各阶段检查 `abortAll`，结束时仅在未暂停时恢复 `running`；`start()` 改用独立状态位判断。 |
| L2 | `ipc.ts:159-162` | `app:quit` 用 `app.exit(0)`，跳过 `will-quit` 清理（`manager.destroy`/`closeDb`/全局快捷键注销）。改用 `app.quit()`。 |
| L3 | `wsServer.ts:43-64` | WS 服务绑定 127.0.0.1 但无任何鉴权，本机任意进程可连上创建下载任务、注入嗅探记录。建议 HELLO 时校验一次性 token（设置里生成、扩展配对一次）。 |
| L4 | `extension/content-sniffer.js:33` | `decodeURIComponent(url.split('/').pop()...)` 遇到畸形 `%` 序列抛 URIError，中断整轮 DOM 扫描。包 try/catch 单条降级。 |
| L5 | `electron/shared/filename.ts:16` | `n.slice(0, 200)` 按 UTF-16 截断可能切断代理对产生非法文件名字符。用 `Array.from(n).slice(0, 200).join('')`。 |
| L6 | `modelscope.ts:338-341` | 魔搭批量下载只挡了 `..`/`\`/前导 `/`，父目录段未过 `sanitizeFilename`：仓库路径含 `:`、结尾空格、Windows 保留名（`con` 等）时 `mkdirSync` 失败或产生异常目录。对每段目录名跑一次 sanitize。 |
| L7 | `src/stores/settings.ts:35-42` | `getSettings()` 的 `if (!current) { current = null; throw ... }` 中 `current = null` 是无效赋值（疑似笔误残留）。 |
| L8 | `DownloadManager.ts:470-478` | `updateTask` 只在传了 `filename` 时重算 `filePath`；仅改 `savePath` 时 `filePath` 不同步。当前 UI 未暴露该入口（`api.updateTask` 无调用方），属潜在坑，接入编辑功能前需修。 |
| L9 | `DownloadManager.ts:120-122` | `resetAfterDoneLatch()` 无任何调用点（死代码），与 H3 呼应——"完成后动作"的一次性守卫只做了一半。 |
| L10 | `main.ts:271-273` | `window-all-closed` 空实现：Windows/Linux 上关闭窗口（`closeToTray=false` 时）应用无窗驻留，只能靠托盘找回。至少在非 mac 平台遵循"关窗即退出"，或在设置里说明。 |
| L11 | `DownloadManager.ts:239` | 任务类型判定 `url.toLowerCase().includes('.m3u8')`：查询串含 `.m3u8`（如 `download?f=a.m3u8&token=...`）会误判为 HLS。应只检查 pathname。 |
| L12 | `HlsTask.ts:186-188` | `EXT-X-BYTERANGE` 正则要求 `@offset`；无 `@` 的"延续上一段偏移"写法未被解析，会整段重复下载拼接导致流损坏。罕见，建议支持或明确报错。 |
| L13 | `FtpTask.ts` / `HlsTask.ts` | 删除运行中任务时，HttpTask 有 `abandoned` 兜底 finalize 竞态，FTP/HLS 没有；FTP 尚有后台连接继续传完才退出的问题（`cancel()` 只等 120ms，不主动断开数据连接）。 |

---

## 五、设计层面值得肯定的实现

审计过程中确认以下处理是正确且考虑周全的，供后续维护参考：

- `HttpTask` 的动态分段边界处理（写盘前二次复查 `seg.end`，`HttpTask.ts:744-764`）正确避免了"切割后旧连接越界写坏新分块"的数据损坏；
- 同会话暂停/恢复不做 revalidate（`HttpTask.ts:242-265`），避免了带签名 CDN 链接"一恢复就重新下载"的经典问题；401/403 时 `refreshFinalUrl` 节流重解析设计合理；
- `probe.ts` 用 GET+Range:0-0 且 `destroy()` 丢弃 body，避免了"探测把大文件偷下完"；
- 令牌桶对"单 chunk 超过桶容量"的死循环防护（`TokenBucket.ts:38-43`）、Speedometer 的 ETA 预热门槛，都是踩过坑后的正确修复；
- 主进程异常兜底（EPIPE 防递归、事件循环阻塞探测器）与日志轮转实现干净；
- preload 白名单 + contextIsolation 配置正确；`sanitizeFilename` 覆盖了 Windows 保留名与结尾点/空格。

## 六、覆盖范围与局限

- 已逐行阅读：主进程全部 25 个 TS 文件、渲染层核心逻辑（store/api/utils/NewTaskDialog/HomeView/TaskRow/TaskGroupRow/TaskDetailDrawer/AskDialogs/ModelsView/MsFileRow/SettingsView/MediaView/TitleBar/CategorySidebar/StatusFooter）、扩展全部 3 个 JS、构建配置。
- 未运行验证：`node_modules` 未安装（无法 typecheck/启动），H1–H4 的结论基于对控制流的确定性分析，置信度高；M/L 项建议修复时配合 `pnpm test:engine` 与手动冒烟。
- `i18n/` 两个语言包、`FdIcon.vue`、`SpeedChart.vue`、`AboutView.vue`、`scripts/` 测试脚本仅做快速浏览，未深审；`out/`、`dist/` 为产物未审计。

---

## 附录：修复记录

审计发现的问题已全部修复（共 27 项：4 高危 / 10 中危 / 13 低危）。修复过程中还发现并修复了 **2 个审计时遗漏的新 bug**（见下方 N1、N2）。

### 修复对照表

| 编号 | 修复方式（关键文件） |
| --- | --- |
| H1 | `HttpTask.resetInternal()` 重置 `abandoned`；新增 `clearFiles()`（只删文件不打废弃标记）；`DownloadManager.restart()` 改用 `clearFiles()`。FTP/HLS 同步获得 `clearFiles()` 与 `abandoned` 标记（顺带覆盖 L13） |
| H2 | `FtpTask.openAndRun()` 末尾调用 `finalize()`；finalize 增加大小校验、`dedupeFilename` 重名去重、5 次改名重试、`abandoned` 检查 |
| H3 | `DownloadManager.maybeAfterDone()` 增加双重守卫：`hasDownloadedThisSession`（在 `onStatus` 回调里标记，秒完成的任务也能覆盖）+ 存在 waiting/paused 任务不触发；`resetAfterDoneLatch()` 接线到 `createTasks()`（顺带覆盖 L9） |
| H4 | 新增 `decryptAesCbc()`：`update()+final()` 完整解密；padding 非法时降级为 `setAutoPadding(false)` + 手动剥填充 |
| M1 | `FtpTask.openAndRun()` 对齐 HttpTask 的 `.part` 丢失防护：进度归零重下 |
| M2 | `initSegments()` 对 `totalSize<=0` 生成 `end=-1` 流式段；`runSegment()` 支持 streaming（REST 续传到 EOF，结束时封口并回填 totalSize） |
| M3 | `makeRangeWriter()` 增加 `onFilled` 回调，区间写满后主动 `client.close()` 截断传输，消除 n/2 倍流量浪费 |
| M4 | `probeAndInit()` 文件名替换增加 `userNamed` 判断与 `sanitizeFilename`；finalize 走 `dedupeFilename` |
| M5 | `DownloadManager.createTasks()` 新增 `avoidPathConflict()`：同名 `.part` 被未完成任务占用时自动加 `(1)` 序号 |
| M6 | 两阶段接管：扩展不再先取消原生下载，改为保存 `reqId→downloadId` 映射；auto 模式建任务成功后、ask 模式用户确认后，主进程广播 `CANCEL_DOWNLOAD` 才取消；用户点"忽略"则浏览器下载继续。涉及 `shared/types`、`wsServer`、`ipc`（新增 `capture:confirm`）、`AskDialogs`（答复去重）、`background.js` |
| M7 | `applySettingsPatch()` 中 `system.globalHotkey` 变更时调用注入的 `registerHotkey` |
| M8 | HLS 分片级断点续传：清单分片数未变且 `.part` 存在时跳过已完成分片、追加写入；取消改为删除 `.part` 防误续传；ETA 按新增进度计算 |
| M9 | `msFetch()` 统一 20 秒超时（AbortController 桥接，兼容外部 signal） |
| M10 | 关机/睡眠确认改为"60 秒后自动执行 + 点击通知取消"，与文案一致（`schedulePowerAction`） |
| L1 | `convertToSingleStream()` 结束前检查 `abortAll`：被暂停/取消时保持停止态，不再强行拉回 `running` |
| L2 | `app:quit` 改用 `app.quit()`，让 before-quit/will-quit 清理链执行 |
| L3 | WS 令牌校验（可选启用）：设置页可生成/复制/清除令牌；扩展弹窗新增令牌输入，令牌变更自动重连；校验失败回 `HELLO_ACK ok:false` 并提示 |
| L4 | `content-sniffer.js` 文件名解码包 try/catch，畸形 % 序列不再中断整轮扫描 |
| L5 | `sanitizeFilename` 截断改为按 Unicode 码点（`Array.from`），不切代理对 |
| L6 | 魔搭批量下载的每级父目录名过 `sanitizeFilename` |
| L7 | `stores/settings.ts` 的 `getSettings()` 清理无效赋值 |
| L8 | `updateTask()` 修改 `savePath` 时同步重算 `filePath` |
| L9 | `resetAfterDoneLatch()` 接线到 `createTasks()`，新任务入队解除一次性闩锁 |
| L10 | `window-all-closed`：非 mac 且未开"关闭到托盘"时随窗口退出 |
| L11 | 任务类型判定只看 pathname（`resolveTaskKind`），查询串含 `.m3u8` 不再误判 |
| L12 | `EXT-X-BYTERANGE` 支持 `@offset` 缺省（延续上一分片区间末尾） |
| L13 | FtpTask/HlsTask 增加 `abandoned` 标记防删除竞态；FTP 暂停/取消主动断开所有连接，不再后台白跑；pause/cancel 增加 `finalizing` 守卫 |

### 审计后新发现并修复

| 编号 | 问题 | 修复 |
| --- | --- | --- |
| N1 | **HLS 无 Referer 全部秒失败**：`fetchText` 把 `referer: undefined` 传入 Node http，抛 `Invalid value "undefined" for header` | 请求头改为按需拼装（`HlsTask.fetchText`） |
| N2 | **HLS 产物只含第 1 个分片**：按序写出游标 `writePos` 按字节长度推进、却当分片索引查表，写完第 0 片后永远匹配不到下一个键，剩余分片堆积在内存、任务假完成 | 游标改为分片索引（`nextWrite++`） |

### 验证

- `npx vue-tsc --noEmit`：0 错误（项目自带 `pnpm typecheck` 用的 `tsc` 不识别 `.vue`，其报错为历史遗留，与本批改动无关）
- `pnpm test:engine`：全部通过（多线程/续传/限速/通配符/不稳定 ETag）
- 定向回归（临时脚本验证后已删除）：
  - afterDone 守卫：启动仅暂停任务 2.5s 不触发 onQueueEmpty；下载完成后触发 1 次 ✓
  - HTTP 任务 restart → 重新下载 → 正常 completed ✓
  - 同名任务自动得到 `dup.bin` / `dup (1).bin` ✓
  - HLS AES-128 解密合并 3 分片逐字节一致 ✓
  - HLS 暂停于 16/20 分片 → 恢复续传完成，产物 10MB 逐字节一致 ✓
