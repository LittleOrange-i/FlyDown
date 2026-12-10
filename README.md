# FlyDown — 多线程高速下载工具

对标 IDM 的多线程下载器，基于 **Electron + Vue 3 + Naive UI** 构建，适配 **Windows / macOS / Linux** 三端。

![技术栈](https://img.shields.io/badge/Electron-33-47848F) ![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D) ![Naive UI](https://img.shields.io/badge/NaiveUI-2-18A058)

## 功能总览

### 下载引擎（主进程）
- **多线程分块下载**：HTTP(S) 每任务 1–64 连接（默认 16），IDM 风格**动态分段**——快连接自动二分"抢夺"剩余最大块
- **断点续传**：分块进度实时落盘 SQLite，应用崩溃/断电重启后精确续传（ETag / Last-Modified 校验，资源变更自动重下）
- **限速**：令牌桶算法，全局 + 单任务两级；支持按时段限速计划
- **自动重试**：指数退避，次数/间隔可配；服务器忽略 Range 时自动退化为单流
- **FTP**：basic-ftp 多连接 + REST 断点续传
- **HLS(m3u8)**：清单解析（主清单自动选最高码率）、AES-128 解密、多连接并行下载分片、按序合并；检测到系统 ffmpeg 时可转封装 MP4
- 磁盘空间预检、文件去重 `(1).zip`、Content-Disposition / RFC 5987 文件名解析、代理（HTTP/SOCKS5）

### 任务管理
- 队列调度（最大并行任务数、高/中/低优先级）
- 暂停/恢复/取消/重新下载、批量删除
- 自动分类：视频/音乐/文档/图片/压缩包/程序/其他 → 各自目录
- **批量任务**：多行 URL 粘贴 + `[001-100]` 通配符展开（支持步长 `[1-100:2]`）
- 任务详情抽屉：每条连接的分块进度条 + 实时速度 + 运行日志

### IDM 特性
- **浏览器接管**：Chrome/Edge/Firefox (MV3) 扩展 + 本地 WebSocket 通信，浏览器下载按规则（扩展名/大小/排除域名）自动转交客户端；支持"自动接管"与"弹窗确认"两种模式
- **剪贴板监控**：复制链接自动弹出新建任务
- **视频嗅探**：扩展观察 webRequest 媒体响应 + 内容脚本扫描 DOM，m3u8/mp4/mpd 一键下载（应用内"媒体嗅探"页）

### 站点抓取（侧边栏分组，持续扩展）
- **魔搭社区（ModelScope）**：内置搜索（直连 API，比官网快）、模型卡片列表（任务标签/下载量/收藏）、仓库文件树三态勾选（默认全选，可逐级筛选子文件）、按 `主目录/模型名/原目录结构` 保存——未勾选的文件与目录不创建不下载；下载复用多线程引擎（断点续传/限速），支持配置访问令牌下载私有/gated 模型

### 系统集成
- 系统托盘（总速度气泡、暂停/恢复全部）、全局快捷键（默认 `Ctrl+Shift+D` 呼出新建任务）
- 开机自启、关闭最小化到托盘、下载完成系统通知
- 定时开始/暂停全部任务、限速时段计划
- 全部任务完成后：无操作/关机/睡眠/退出
- 深浅双主题（跟随系统）、中英文界面

## 开发

```bash
# 环境要求: Node.js 18+，建议 pnpm；Windows 编译原生模块需 VS Build Tools（一般预编译产物足够）
pnpm install          # 安装依赖（自动为 Electron ABI 重建 better-sqlite3）
pnpm dev              # 开发模式（热重载）
pnpm typecheck        # 类型检查
pnpm test:engine      # 引擎冒烟测试（本地 Range 服务器验证多线程/续传/限速/批量）
```

> 注意：每次执行 `pnpm install` 后，better-sqlite3 会被重建为 Node ABI，需要再执行
> `node scripts/postinstall.mjs` 切回 Electron ABI，否则 `pnpm dev` 会报 NODE_MODULE_VERSION 错误。

## 打包（三端）

```bash
pnpm dist:win     # Windows NSIS 安装包 (x64)
pnpm dist:mac     # macOS DMG (x64 + arm64，未签名；签名需配置 CSC_LINK)
pnpm dist:linux   # Linux AppImage + deb (x64)
```

产物输出在 `dist/`。图标由 `pnpm icons` 重新生成（纯 Node 实现，无图像库依赖）。

## 版本发布（一键升级 + GitHub Actions）

版本号以 git tag 为准，脚本会自动同步 `package.json` 与 `electron/shared/constants.ts` 中的 `APP_VERSION`，无需手改：

```bash
pnpm release patch        # 基于最新 tag 递增补丁号，如 1.0.4 -> 1.0.5
pnpm release minor        # 1.0.4 -> 1.1.0
pnpm release major        # 1.0.4 -> 2.0.0
pnpm release 1.2.0        # 指定版本号
pnpm release 1.2.0 --no-push   # 仅在本地提交 + 打 tag
```

脚本会提交 `chore(release): x.y.z`、创建同名 tag（与历史 tag 一致，不带 `v` 前缀）并推送。推送 tag 后
[release.yml](.github/workflows/release.yml) 自动在 Windows / macOS / Linux 三平台构建并发布 GitHub Release：

- Windows：`FlyDown-x.y.z.exe`（NSIS x64）
- macOS：`FlyDown-x.y.z-x64.dmg`、`FlyDown-x.y.z-arm64.dmg`（未签名）
- Linux：`FlyDown-x.y.z.AppImage`、`FlyDown-x.y.z.deb`

也可以在 GitHub Actions 页面手动运行 **Release** 工作流，填写版本号（留空则使用 `package.json` 的版本）。

## 浏览器扩展安装（重要）

应用内 **设置 → 浏览器接管** 有图文指引，核心步骤：

1. 点击"打开扩展目录"，记下该 `extension/` 目录的完整路径（打包版在资源目录的 `extension/` 下）
2. 打开 Chrome/Edge 的 `chrome://extensions`（Edge 为 `edge://extensions`）
3. 开启右上角 **开发者模式**
4. 点击 **加载已解压的扩展程序**，选择上面的 `extension/` 目录
5. 扩展图标出现后，点击扩展图标确认"已连接 FlyDown ●"（需先启动 FlyDown 应用）

此后浏览器里命中规则的下载（如 `.zip/.exe/.mp4/...` 且大于 1MB）会被自动接管，可在设置中调整规则或改为"弹窗确认"模式。

## 目录结构

```
├─ electron/                # 主进程
│  ├─ main.ts               # 入口：窗口/托盘/快捷键/装配
│  ├─ preload.ts            # contextBridge 白名单 API
│  ├─ shared/               # 主渲染共享类型与 IPC 契约
│  └─ services/
│     ├─ engine/            # 下载引擎
│     │  ├─ DownloadManager.ts   # 队列调度/并发/聚合
│     │  ├─ HttpTask.ts          # 多线程分块 + 动态分段 + 续传
│     │  ├─ SegmentWorker.ts     # 单连接 worker
│     │  ├─ TokenBucket.ts       # 令牌桶限速
│     │  ├─ probe.ts             # 探测/重定向/代理
│     │  ├─ FtpTask.ts / HlsTask.ts
│     │  └─ speed.ts / types.ts
│     ├─ db.ts / settings.ts     # SQLite 数据层
│     ├─ wsServer.ts             # 扩展 WebSocket 服务
│     ├─ tray.ts / clipboardMonitor.ts / scheduler.ts
│     └─ ipc.ts / notifications.ts / powerActions.ts
├─ src/                     # 渲染进程 (Vue 3 + Naive UI + Pinia)
│  ├─ views/                # Home / Settings / Media / About
│  ├─ components/           # TaskRow / NewTaskDialog / TaskDetailDrawer / SpeedChart ...
│  ├─ stores/               # tasks / settings / app
│  └─ i18n/                 # zh-CN / en-US
├─ extension/               # 浏览器扩展 (MV3)
├─ scripts/                 # 图标生成 / postinstall / 引擎测试
└─ electron-builder.yml     # 三端打包配置
```

## 已知说明

- macOS 构建默认未签名（`identity: null`），分发时需自备 Apple 开发者证书
- MV3 扩展拦截下载存在极小概率竞态（浏览器下载先完成时放弃接管），扩展弹窗可手动嗅探兜底
- HLS 首版合并为 `.ts`；安装 ffmpeg 后下载 `.mp4` 地址自动转封装
- 计划中：BT/磁力链接、自动更新；站点抓取已落地"魔搭社区"，后续按站点逐步扩展
