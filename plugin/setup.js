/**
 * 本机环境：命令行引擎 dsh-cu 在哪、光标浮层在不在、DSH 有没有系统权限、用户设置。
 * 工具（index.js）和 DSH 设置页（panel.js）共用。
 */

import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/** 安装包里自带的程序（发版时编好的通用程序，Apple 芯片和 Intel 都能跑），见 tools/build-bin.mjs */
const BUNDLED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin')

/** 自带的程序：在就确保能执行（个别安装方式会丢掉可执行位），回路径；不在回 null */
function bundled(name) {
  if (process.platform !== 'darwin') return null
  const p = path.join(BUNDLED_DIR, name)
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return p
  } catch {}
  try {
    fs.chmodSync(p, 0o755)
    fs.accessSync(p, fs.constants.X_OK)
    return p
  } catch {
    return null
  }
}

// 找 dsh-cu 的位置：先看环境变量，再看插件自带的，再看 install.sh 装的位置，最后是开发目录（本机调试用）
const CANDIDATES = [
  ['env', process.env.DSH_CU_BIN],
  ['bundled', bundled('dsh-cu')],
  ['installed', path.join(os.homedir(), '.dsh/bin/dsh-cu')],
  ['dev', path.join(os.homedir(), 'Projects/dsh-cua-patched/tools/dsh-cu')],
].filter(([, p]) => p)

export const INSTALL_CMD = 'git clone https://github.com/OrderG-X/dsh-mac-computer-use.git && cd dsh-mac-computer-use && ./install.sh'

/** 引擎更新：在家目录拉（或更新）一份源码再重装。之前在别处 clone 过也没关系，装的都是 ~/.dsh/bin */
export const UPDATE_CMD = 'cd ~ && { [ -d dsh-mac-computer-use ] || git clone https://github.com/OrderG-X/dsh-mac-computer-use.git; } && cd dsh-mac-computer-use && git pull --ff-only && ./install.sh'

/** 协议号不变的引擎增强（dsh-cu features）。缺了不拦着用，只在设置页提示「引擎可以更新」 */
export const ENGINE_FEATURES = [
  'window-shot', 'serve-v3', 'wait-v1', 'batch-v1',
  'input-v1', 'verify-v1', 'drill-v1', 'winstate-v1', 'captions-v1',
]

/** 找不到二进制时的报错：必须自带公开安装步骤，不能只有本机才看得懂的路径提示。 */
export const INSTALL_HINT = [
  '找不到命令行引擎 dsh-cu。插件安装包里本来自带一份；先在 DSH 里把插件更新到最新版或重装一次。',
  '还是不行的话，自己从源码编译（一次性）：',
  '1. 装 Xcode 命令行工具（提供 swiftc）：xcode-select --install',
  '2. 拉源码并编译：',
  `     ${INSTALL_CMD}`,
  '   它会用 swiftc 编译 dsh-cu 与光标浮层，装到 ~/.dsh/bin/',
  '3. 回到这里重试即可（想看装没装好：ls ~/.dsh/bin/dsh-cu）',
  '二进制在别处的话，用 DSH_CU_BIN=/path/to/dsh-cu 指过去。',
].join('\n')

/** @returns {{ path: string, source: 'env'|'bundled'|'installed'|'dev' } | null} */
export function findBin() {
  for (const [source, p] of CANDIDATES) {
    try { fs.accessSync(p, fs.constants.X_OK); return { path: p, source } } catch {}
  }
  return null
}

const installedOverlay = path.join(os.homedir(), '.dsh/bin/dsh-cursor-overlay')
export const OVERLAY = process.env.DSH_CU_OVERLAY || bundled('dsh-cursor-overlay') || installedOverlay
const overlayBinaries = process.env.DSH_CU_OVERLAY
  ? [OVERLAY]
  : [path.join(BUNDLED_DIR, 'dsh-cursor-overlay'), installedOverlay]

function overlayDir() {
  if (process.env.DSH_CU_OVERLAY_DIR) return process.env.DSH_CU_OVERLAY_DIR
  if (process.platform === 'darwin') {
    try {
      const dir = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()
      if (dir) return dir
    } catch {}
  }
  return os.tmpdir()
}

const dir = overlayDir()
export const FIFO = path.join(dir, 'dsh-cursor.fifo')
// dsh-cursor-overlay.pid 由 Swift 浮层用 O_EXLOCK 独占创建与清理，Node 绝不写删，避免双进程竞争删掉活跃锁 inode；
// dsh-cursor-overlay.launcher.pid 仅用于兼容不写 PID 的旧版浮层，由 Node 侧记录与清理。
const PID_FILE = path.join(dir, 'dsh-cursor-overlay.pid')
const LAUNCHER_PID_FILE = path.join(dir, 'dsh-cursor-overlay.launcher.pid')
const uid = process.getuid?.()
const { O_RDONLY, O_WRONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants

// 只操作当前账号的普通 PID 文件和 FIFO，路径若被换成链接或其它文件则跳过。
export function fifoOpen() {
  let fd
  try {
    fd = fs.openSync(FIFO, O_WRONLY | O_NONBLOCK | O_NOFOLLOW)
    const st = fs.fstatSync(fd)
    if (st.uid === uid && st.isFIFO()) return fd
  } catch {}
  if (fd !== undefined) fs.closeSync(fd)
  return -1
}

function readPidFile(file) {
  let fd
  try {
    fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    const st = fs.fstatSync(fd)
    if (st.uid !== uid || !st.isFile() || st.size > 16) return null
    const raw = fs.readFileSync(fd, 'utf8').trim()
    const pid = Number(raw)
    if (/^[1-9]\d*$/.test(raw) && pid > 1 && pid <= 0x7fffffff) return pid
  } catch {} finally { if (fd !== undefined) fs.closeSync(fd) }
  return null
}

export function clearOverlayPid(pid) {
  if (pid && readPidFile(LAUNCHER_PID_FILE) === pid) {
    try { fs.unlinkSync(LAUNCHER_PID_FILE) } catch {}
  }
}

// 老二进制不会自行写 PID：记在独立的 launcher 文件里，绝不碰浮层独占的 O_EXLOCK 锁文件。
export function recordOverlayPid(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return
  try { fs.writeFileSync(LAUNCHER_PID_FILE, String(pid) + '\n', { flag: 'wx', mode: 0o600 }) } catch {}
}

function checkOverlayPid(pid) {
  if (pid === null) return 'stale'
  try {
    // comm 是可执行文件名；参数中出现浮层名的 shell、编辑器等不会匹配。
    const row = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=,comm='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
    }).trim()
    const match = /^(\d+)\s+(.+)$/.exec(row)
    if (match && Number(match[1]) === uid && path.basename(match[2]) === 'dsh-cursor-overlay') {
      // 其它目录下也可能有同名程序；只信配置或安装位置对应的可执行文件。
      if (!path.isAbsolute(match[2])) return 'stale'
      const executable = fs.realpathSync(match[2])
      const known = overlayBinaries.some(file => {
        try { return fs.realpathSync(file) === executable } catch { return false }
      })
      return known ? 'valid' : 'stale'
    }
    return 'stale'
  } catch (err) {
    return err.status === 1 ? 'stale' : 'error'
  }
}

function verifiedOverlayPid() {
  const ownPid = readPidFile(PID_FILE)
  if (ownPid !== null && checkOverlayPid(ownPid) === 'valid') return ownPid
  const launcherPid = readPidFile(LAUNCHER_PID_FILE)
  if (launcherPid !== null) {
    const status = checkOverlayPid(launcherPid)
    if (status === 'valid') return launcherPid
    if (status === 'stale') clearOverlayPid(launcherPid) // 仅清理 Node 自己的兜底文件，绝不删浮层锁文件
  }
  return null
}

export function overlayRunning() {
  const fd = fifoOpen()
  if (fd < 0) return verifiedOverlayPid() !== null
  fs.closeSync(fd)
  return true
}

export function overlayState() {
  let installed = false
  try { fs.accessSync(OVERLAY, fs.constants.X_OK); installed = true } catch {}
  return { installed, running: overlayRunning() }
}

export async function stopOverlay() {
  const pid = verifiedOverlayPid()
  const fd = fifoOpen()
  if (fd >= 0) {
    let sent = false
    try { sent = fs.writeSync(fd, 'quit\n') === 5 } catch {} finally { fs.closeSync(fd) }
    if (sent && pid) await delay(200)
  }
  // 在宽限期内可能已经退出、重启或换了 PID；只给本次要停且仍能核实的进程发信号。
  if (pid && verifiedOverlayPid() === pid) {
    try { process.kill(pid, 'SIGTERM') } catch (err) {
      if (err.code === 'ESRCH') clearOverlayPid(pid)
      return
    }
    // 从其它宿主启动的旧浮层没有 exit 回调清理记录。
    for (let attempt = 0; attempt < 8; attempt++) {
      await delay(25)
      if (verifiedOverlayPid() !== pid) break
    }
  }
}

// ── 系统权限 ────────────────────────────────────────────────────────────────
// osascript 是 DSH 派生出来的，系统按「负责的应用」算权限，所以这里查到的就是 DSH 自己有没有。
// CGPreflightScreenCaptureAccess 不在 JXA 的默认桥里，得手动 bind。

const PERM_JXA = [
  'ObjC.import("ApplicationServices")',
  'ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []])',
  'JSON.stringify({ screen: $.CGPreflightScreenCaptureAccess(), ax: $.AXIsProcessTrusted() })',
].join(';')

let permCache = { at: 0, value: null }

/** @returns {Promise<{ screen: boolean|null, ax: boolean|null }>} null = 查不出来 */
export async function permissions(maxAgeMs = 5000, bin = findBin()?.path) {
  if (permCache.value && permCache.bin === bin && Date.now() - permCache.at < maxAgeMs) return permCache.value
  const probe = (file, args) => new Promise(resolve => {
    execFile(file, args, { timeout: 5000 }, (err, out) => {
      try { resolve(err ? null : JSON.parse(String(out))) } catch { resolve(null) }
    })
  })
  const status = bin && await probe(bin, ['status'])
  const p = status?.engineProtocol === '2'
    ? { screen: status.screenRecording, ax: status.accessibility, sessionState: status.sessionState }
    : await probe('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PERM_JXA])
  const value = { engineProtocol: status?.engineProtocol ?? null, screen: typeof p?.screen === 'boolean' ? p.screen : null,
    ax: typeof p?.ax === 'boolean' ? p.ax : null, sessionState: p?.sessionState || 'unknown' }
  permCache = { bin, at: Date.now(), value }
  return value
}

export const SETTINGS_PANES = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  ax: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
}

// ── 用户设置 ────────────────────────────────────────────────────────────────
// 存在 ~/.dsh/dsh-mac-computer-use.json。每次现读（文件很小），设置页一改马上生效，不用重启 DSH。

export const CONFIG_FILE = process.env.DSH_CU_CONFIG || path.join(os.homedir(), '.dsh/dsh-mac-computer-use.json')
const DEFAULTS = { showCursor: true }

export function readConfig() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) } } catch { return { ...DEFAULTS } }
}

export function writeConfig(patch) {
  const next = { ...readConfig(), ...patch }
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n')
  return next
}
