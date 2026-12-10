#!/usr/bin/env node
/**
 * FlyDown 版本发布管理
 *
 * 版本号以 git tag 为准，脚本自动同步所有需要手改的文件，避免遗漏：
 *   - package.json 的 version
 *   - electron/shared/constants.ts 的 APP_VERSION
 *
 * 用法：
 *   pnpm release patch            基于最新 git tag 递增补丁号（minor / major 同理）
 *   pnpm release 1.0.5            指定版本号
 *   pnpm release 1.0.5 --no-push  只提交并打 tag，不推送
 *   node scripts/release.mjs --set 1.0.5
 *                                 仅同步版本号文件，不做任何 git 操作（GitHub Actions 使用）
 *
 * 执行流程：同步版本号文件 -> 提交 chore(release): x.y.z -> 打 tag（与历史一致，不带 v 前缀）-> 推送。
 * 推送 tag 后，.github/workflows/release.yml 会自动构建 Windows / macOS / Linux
 * 安装包并创建对应 GitHub Release。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkgPath = resolve(root, 'package.json')
const constantsPath = resolve(root, 'electron/shared/constants.ts')

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const BUMP_TYPES = ['patch', 'minor', 'major']

function fail(msg) {
  console.error(`\n[release] 错误: ${msg}\n`)
  process.exit(1)
}

function gitOut(args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function gitRun(args) {
  execFileSync('git', args, { cwd: root, stdio: 'inherit' })
}

function pkgVersion() {
  return JSON.parse(readFileSync(pkgPath, 'utf8')).version
}

function compareSemver(a, b) {
  const pa = a.split('+')[0].split('-')[0].split('.').map(Number)
  const pb = b.split('+')[0].split('-')[0].split('.').map(Number)
  return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2]
}

/** 最新版本以本地 tag 为准，没有 tag 时回退到 package.json */
function latestTagVersion() {
  let out
  try {
    out = gitOut(['tag', '--list'])
  } catch {
    return null
  }
  const versions = out
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/^v/, ''))
    .filter((s) => SEMVER_RE.test(s))
  versions.sort(compareSemver)
  return versions.length ? versions[versions.length - 1] : null
}

function bump(base, type) {
  const [major, minor, patch] = base.split('+')[0].split('-')[0].split('.').map(Number)
  if (type === 'major') return `${major + 1}.0.0`
  if (type === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

function tagExists(tag) {
  try {
    gitOut(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`])
    return true
  } catch {
    return false
  }
}

function writeVersion(version) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.version = version
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)

  const src = readFileSync(constantsPath, 'utf8')
  const re = /(export const APP_VERSION = ')[^']*(')/
  if (!re.test(src)) fail(`未在 ${constantsPath} 中找到 APP_VERSION 定义`)
  writeFileSync(constantsPath, src.replace(re, `$1${version}$2`))
}

function usage() {
  console.log(`
FlyDown 版本发布

  pnpm release patch            基于最新 git tag 递增补丁号（minor / major 同理）
  pnpm release 1.0.5            指定版本号
  pnpm release 1.0.5 --no-push  只提交并打 tag，不推送
  node scripts/release.mjs --set 1.0.5
                                仅同步版本号文件，不做 git 操作（CI 使用）
`)
}

const args = process.argv.slice(2)
if (!args.length || args.includes('--help') || args.includes('-h')) {
  usage()
  process.exit(args.length ? 0 : 1)
}

const setOnly = args.includes('--set')
const noPush = args.includes('--no-push')
const input = args.find((a) => !a.startsWith('-'))

if (!input) fail('缺少版本号参数')

const base = latestTagVersion() ?? pkgVersion()
let version
const normalized = input.replace(/^v/, '')
if (SEMVER_RE.test(normalized)) {
  version = normalized
} else if (BUMP_TYPES.includes(input)) {
  version = bump(base, input)
} else {
  fail(`无效的版本号或递增类型: ${input}（支持 x.y.z / patch / minor / major）`)
}

if (!setOnly && tagExists(version)) {
  fail(`tag ${version} 已存在，请使用更大的版本号`)
}

console.log(`[release] 当前版本: ${base} -> 目标版本: ${version}`)
writeVersion(version)
console.log('[release] 已同步 package.json 与 electron/shared/constants.ts')

if (setOnly) {
  console.log('[release] --set 模式：仅同步文件，跳过 git 操作')
  process.exit(0)
}

const VERSION_FILES = ['package.json', 'electron/shared/constants.ts']
const changed = gitOut(['status', '--porcelain', '--', ...VERSION_FILES])
if (changed) {
  gitRun(['commit', '-m', `chore(release): ${version}`, '--', ...VERSION_FILES])
  console.log('[release] 已提交版本号变更')
} else {
  console.log('[release] 版本号文件无变化，跳过提交')
}

if (!tagExists(version)) {
  gitRun(['tag', version])
  console.log(`[release] 已创建 tag: ${version}`)
}

if (noPush) {
  console.log(`[release] 已跳过推送，手动触发发布请执行: git push origin HEAD && git push origin ${version}`)
} else {
  gitRun(['push', 'origin', 'HEAD'])
  gitRun(['push', 'origin', version])
  console.log('[release] 推送完成，GitHub Actions 将自动构建三平台安装包并发布 Release')
}
