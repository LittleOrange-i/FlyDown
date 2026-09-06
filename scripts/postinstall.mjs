/**
 * postinstall: 让 better-sqlite3 匹配 Electron 的 ABI。
 * 优先用 prebuild-install 直接下载 Electron 预编译产物；失败则回退 @electron/rebuild（需本机编译工具链）。
 */
import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bs3Dir = resolve(root, 'node_modules/better-sqlite3')
const electronPkg = resolve(root, 'node_modules/electron/package.json')

function electronVersion() {
  if (existsSync(electronPkg)) {
    try {
      return JSON.parse(readFileSync(electronPkg, 'utf8')).version
    } catch { /* ignore */ }
  }
  return null
}

function run(cmd, cwd) {
  console.log(`[postinstall] > ${cmd}  (cwd=${cwd})`)
  execSync(cmd, { cwd, stdio: 'inherit' })
}

const ver = electronVersion()
if (!ver || !existsSync(bs3Dir)) {
  console.log('[postinstall] electron 或 better-sqlite3 未安装，跳过 rebuild（可能处于依赖安装中途）')
  process.exit(0)
}

console.log(`[postinstall] electron=${ver}, rebuilding better-sqlite3 for electron ABI...`)

// 方式一：better-sqlite3 自带 prebuild-install，直接拉取 electron 平台预编译文件
try {
  run(`npx --no-install prebuild-install -r electron -t ${ver} --verbose`, bs3Dir)
  console.log('[postinstall] OK: downloaded electron prebuild for better-sqlite3')
  process.exit(0)
} catch (e) {
  console.log('[postinstall] prebuild-install failed, fallback to @electron/rebuild ...')
}

// 方式二：@electron/rebuild（可能需要本地编译工具链）
try {
  run(`npx --no-install @electron/rebuild -f -w better-sqlite3 -v ${ver}`, root)
  console.log('[postinstall] OK: rebuilt better-sqlite3 via @electron/rebuild')
} catch (e) {
  console.warn('[postinstall] WARN: better-sqlite3 未成功匹配 Electron ABI。')
  console.warn('  开发模式 `pnpm dev` 时若报 NODE_MODULE_VERSION 错误，请安装编译工具链后执行:')
  console.warn('  npx @electron/rebuild -f -w better-sqlite3')
}
