// 真实 HTTP 路由；DSH 两代宿主身份、权限查询和命令行引擎都由测试提供。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { after, test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { tmp, overlay, fifo, pidFile, launcherPidFile, signalTargets, signals } from './test-fixture.mjs'

const { panelHandler, PANEL_ROUTE } = await import('../plugin/panel.js')
const { overlayState, stopOverlay, readConfig, clearOverlayPid, recordOverlayPid } = await import('../plugin/setup.js')
const { apply } = await import('../plugin/index.js')

let peer, connection, subConnection, route
const tools = new Map()
const origin = () => `http://127.0.0.1:${server.address().port}`
apply({
  tools: { register: (t) => tools.set(t.name, t) },
  get: (name) => name === 'connection' ? connection : undefined,
  inject: (_deps, cb) => cb({
    effect: (fn) => fn(), get: () => subConnection,
    webServer: { register: (r) => { route = r }, getOrigin: origin },
  }),
})
const server = http.createServer((req, res) => route.handler(req, res, peer))
server.listen(0, '127.0.0.1')
await once(server, 'listening')
after(() => new Promise(resolve => server.close(resolve)))

async function request(method = 'GET', body, headers = {}) {
  const res = await fetch(origin() + PANEL_ROUTE, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
  })
  return { status: res.status, body: await res.json() }
}
const off = { action: 'cursor', on: false }
const owner = { principal: { kind: 'owner' } }

test('设置路由要求宿主鉴权，读状态使用隔离的引擎和权限数据', async () => {
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, PANEL_ROUTE)
  assert.equal(route.auth, 'required')
  const { status, body } = await request()
  assert.equal(status, 200)
  assert.equal(body.showCursor, true)
  assert.match(body.installCmd, /install\.sh/)
  assert.equal(body.platform, process.platform)
  if (process.platform === 'darwin') {
    assert.deepEqual(body.bin, { source: 'env', outdated: false })
    assert.equal(body.windows, 2)
    assert.deepEqual(body.perms, { screen: true, ax: false, sessionState: 'unlocked' })
    assert.deepEqual(body.overlay, { installed: false, running: false })
  }
})

test('0.2.3 优先检查 peer，只放行 owner，拒绝跨站且无设置副作用', async () => {
  connection = { requestRejection: () => 401 }
  try {
    peer = owner
    assert.equal((await request()).status, 200)
    for (const headers of [
      { origin: 'https://other.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site', origin: origin() },
    ]) assert.equal((await request('POST', off, headers)).status, 403)
    for (peer of [null, {}, { principal: { kind: 'agent' } }]) {
      assert.equal((await request('POST', off)).status, 403)
    }
    assert.equal(readConfig().showCursor, true)
  } finally { peer = connection = undefined }
})

test('0.2.2 读取 ctx 或 sub 的 connection，保留 401/403，接口损坏则拒绝', async () => {
  try {
    for (const status of [401, 403]) {
      let seen
      connection = { requestRejection: (req) => { seen = req; return status } }
      assert.equal((await request('POST', off)).status, status)
      assert.equal(seen.url, PANEL_ROUTE)
    }
    connection = undefined
    subConnection = { requestRejection: () => 401 }
    assert.equal((await request()).status, 401)
    subConnection = { requestRejection: req => req.headers.cookie === 'session=test-owner' ? null : 401 }
    const cookie = 'session=test-owner'
    assert.equal((await request('GET', undefined, { origin: 'dsh-app://app', cookie })).status, 200)
    assert.equal((await request('POST', off, { 'sec-fetch-site': 'cross-site', cookie })).status, 403)
    for (subConnection of [{}, { requestRejection: () => { throw Error('unavailable') } }]) {
      assert.equal((await request('POST', off)).status, 403)
    }
    assert.equal(readConfig().showCursor, true)
  } finally { connection = subConnection = undefined }
})

// 直接提供传输层地址，覆盖远程连接；不能让 HTTP 客户端自己指定 peer 或地址。
async function transport({ host, from, remote = '192.0.2.1', peer, connection }) {
  const handler = panelHandler({ origin, connection })
  const req = { method: 'GET', headers: { host, origin: from }, socket: { remoteAddress: remote } }
  let status
  await handler(req, { writeHead: (code) => { status = code }, end() {} }, peer)
  return status
}

test('远程 owner 可同 Host 或同 Origin；桌面壳限回环，旧宿主只接受本机请求', async () => {
  const host = 'dsh.example'
  assert.equal(await transport({ host, from: 'https://dsh.example', peer: owner }), 200)
  assert.equal(await transport({ host, from: origin(), peer: owner }), 200)
  assert.equal(await transport({ host, from: 'dsh-app://app', peer: owner }), 403)
  assert.equal(await transport({ host, from: origin() }), 403)
  assert.equal(await transport({ host, remote: '127.0.0.1' }), 403)
  assert.equal(await transport({ host: 'localhost' }), 403)
  assert.equal(await transport({ host: 'localhost', remote: '::1', connection: () => { throw Error() } }), 403)
  for (peer of [owner, undefined]) {
    assert.equal((await request('GET', undefined, { origin: 'dsh-app://app' })).status, 200)
  }
  assert.equal((await request('GET', undefined, { origin: origin().replace('127.0.0.1', 'localhost') })).status, 200)
  assert.equal((await request('POST', off, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await request('POST', off, { origin: 'https://other.example' })).status, 403)
})

test('设置开关可写，非 JSON、未知动作和面板不执行', async () => {
  assert.equal((await request('POST', off, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await request('POST', off, { 'content-type': 'application/json-patch+json' })).status, 415)
  assert.equal((await request('POST', { action: 'unknown' })).status, 400)
  assert.equal((await request('POST', { action: 'openSettings', pane: 'camera' })).status, 400)
  assert.equal((await request('POST', off)).body.showCursor, false)
  assert.equal(readConfig().showCursor, false)
  assert.equal((await request('POST', { ...off, on: true })).body.showCursor, true)
  assert.equal(readConfig().showCursor, true)
})

test('设置卡在两代宿主的网页和桌面来源下，读取和保存均携带同源凭证', async () => {
  const client = fs.readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8')
  try {
    for (peer of [owner, undefined]) {
      for (const from of [origin(), 'dsh-app://app']) {
        connection = { requestRejection: req => req.headers.cookie === 'session=owner' ? null : 401 }
        const requests = []
        let card, change, initial = true
        // 挂载实际注册的设置卡，只替代宿主提供的 React hooks、定时器和传输层。
        const react = {
          createElement(type, props) {
            if (type === 'input' && props.role === 'switch') change = props.onChange
            if (typeof type === 'function') return type(props)
          },
          useState(value) {
            if (initial) { value = { platform: 'darwin', showCursor: true }; initial = false }
            return [value, () => {}]
          },
          useEffect: effect => effect(), useRef: current => ({ current }), useCallback: cb => cb,
        }
        const load = ({ factory }) => factory(id => id === 'react' ? react : null).apply({
          effect: cb => cb(), slots: { register: (_slot, component) => { card = component } },
        })
        runInNewContext(client, {
          window: { __ModuleLoader__: { load } }, setInterval() {},
          fetch(url, options) {
            assert.equal(url, PANEL_ROUTE)
            assert.equal(options.credentials, 'same-origin')
            const response = fetch(origin() + url, { ...options, headers: { ...options.headers, origin: from, cookie: 'session=owner' } })
            requests.push({ options, response })
            return response
          },
        })
        card({ view: 'page' })
        await change({ target: { checked: false } })
        assert.equal(requests.length, 2)
        assert.equal(requests[0].options.cache, 'no-store')
        assert.equal(requests[1].options.method, 'POST')
        assert.equal(requests[1].options.headers['content-type'], 'application/json')
        assert.deepEqual(JSON.parse(requests[1].options.body), off)
        for (const { response } of requests) assert.equal((await response).status, 200)
        assert.equal(readConfig().showCursor, false)
      }
    }
  } finally {
    connection = peer = undefined
    await request('POST', { ...off, on: true })
  }
})

test('进程源代码禁止按名称扫描或批量停止', () => {
  for (const file of ['plugin/index.js', 'plugin/setup.js', 'tools/dsh-cu.swift', 'cursor/cursor-overlay.swift']) {
    assert.doesNotMatch(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), /\b(?:pkill|killall|pgrep)\b/, file)
  }
})

test('普通文件、符号链接和非法 PID 不会收到光标指令或信号', async () => {
  const target = path.join(tmp, 'untouched')
  fs.writeFileSync(target, 'untouched')
  for (const link of [false, true]) {
    if (link) fs.symlinkSync(target, fifo)
    else fs.writeFileSync(fifo, 'untouched')
    for (const value of ['-1', '0', '1', '2x', '2147483648']) {
      fs.writeFileSync(pidFile, value)
      await stopOverlay()
      assert.equal(overlayState().running, false)
    }
    assert.equal(fs.readFileSync(fifo, 'utf8'), 'untouched')
    fs.unlinkSync(fifo)
  }
  fs.unlinkSync(pidFile)
  fs.symlinkSync(target, pidFile)
  await stopOverlay()
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched')
  fs.unlinkSync(pidFile)
  assert.deepEqual(signals, [])
})

test('PID 被其它程序复用时，命令行参数即使含浮层名也不能收到信号', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)', overlay])
  const exited = once(child, 'exit')
  // 信号守卫仅授权这个测试子进程，可以从真实退出状态识别误杀。
  signalTargets.add(child.pid)
  fs.writeFileSync(pidFile, String(child.pid))
  await stopOverlay()
  assert.deepEqual(await exited, [0, null])
  assert.deepEqual(signals, [])
  fs.writeFileSync(launcherPidFile, String(child.pid))
  await stopOverlay()
  assert.equal(fs.existsSync(launcherPidFile), false)
  // Swift 独占的 O_EXLOCK 锁文件绝不能被 Node 侧清理或删除
  fs.writeFileSync(pidFile, String(child.pid))
  clearOverlayPid(child.pid)
  await stopOverlay()
  assert.equal(fs.existsSync(pidFile), true)
  fs.unlinkSync(pidFile)
  signalTargets.delete(child.pid)
})

test('旧版浮层由插件记录 PID，优先 FIFO quit；无 FIFO 时只对已核实的 PID 发 TERM，且绝不误删浮层独占锁文件', { skip: process.platform !== 'darwin' }, async () => {
  // 私有原生替身与真实浮层同名，只有 FIFO 和 8 秒寿命，没有 GUI，也不写 PID。
  const src = path.join(tmp, 'overlay.c')
  fs.writeFileSync(src, `#include <sys/stat.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  alarm(8);
  if (argc == 2) { usleep(300000); return 0; }
  if (argc < 3) { pause(); return 1; }
  if (mkfifo(argv[2], 0600)) return 2;
  FILE *in = fdopen(open(argv[2], O_RDWR), "r");
  char line[512];
  while (fgets(line, sizeof(line), in)) {
    if (!strcmp(line, "quit\\n")) { unlink(argv[2]); return 0; }
  }
  return 3;
}`)
  const cc = spawnSync('/usr/bin/cc', [src, '-o', overlay], { encoding: 'utf8' })
  assert.equal(cc.status, 0, cc.stderr)
  await tools.get('desktop_scroll').execute({ pid: 41, x: 0, y: 0, dy: 1 })
  const started = Number(fs.readFileSync(launcherPidFile, 'utf8').trim())
  assert.ok(started > 1)
  assert.equal(fs.existsSync(pidFile), false)
  assert.equal(overlayState().running, true)
  await stopOverlay()
  assert.deepEqual(signals, [])
  assert.equal(overlayState().running, false)
  assert.equal(fs.existsSync(launcherPidFile), false)
  assert.equal(fs.existsSync(fifo), false)

  const otherDir = path.join(tmp, 'other')
  fs.mkdirSync(otherDir)
  const otherBin = path.join(otherDir, path.basename(overlay))
  fs.copyFileSync(overlay, otherBin)
  const decoy = spawn(otherBin, ['wait'])
  const decoyExit = once(decoy, 'exit')
  signalTargets.add(decoy.pid)
  fs.writeFileSync(pidFile, String(decoy.pid))
  await stopOverlay()
  assert.deepEqual(await decoyExit, [0, null])
  assert.deepEqual(signals, [])
  fs.unlinkSync(pidFile)
  signalTargets.delete(decoy.pid)

  const child = spawn(overlay, [])
  const exited = once(child, 'exit')
  signalTargets.add(child.pid)
  // 浮层自有锁文件可被识别并精准发 TERM，但 Node 侧不 unlink 它（由浮层自身 atexit 清理）
  fs.writeFileSync(pidFile, String(child.pid))
  recordOverlayPid(child.pid)
  assert.equal(overlayState().running, true)
  await stopOverlay()
  assert.deepEqual(await exited, [null, 'SIGTERM'])
  assert.deepEqual(signals, [[child.pid, 'SIGTERM']])
  assert.equal(fs.existsSync(pidFile), true)
  assert.equal(fs.existsSync(launcherPidFile), false)
  fs.unlinkSync(pidFile)
  assert.equal(overlayState().running, false)
  signalTargets.delete(child.pid)
})

test('设置页实际摘要区分辅助功能、可选录屏、锁屏与引擎状态', () => {
  const client = fs.readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8')
  for (const [perms, expected, outdated] of [
    [{ ax: true, screen: false }, /可以用了|Ready/, false],
    [{ ax: null, screen: true }, /辅助功能|Accessibility/, false],
    [{ ax: false, screen: true }, /辅助功能|Accessibility/, false],
    [{ ax: true, sessionState: 'locked' }, /解锁|[Uu]nlock/, false],
    [{ ax: true }, /引擎|engine/, true],
  ]) {
    let card
    const state = { platform: 'darwin', bin: { outdated }, perms, windows: 2 }
    const react = {
      createElement: (type, props) => typeof type === 'function' ? type(props) : undefined,
      useState: () => [state, () => {}], useEffect() {}, useRef: current => ({current}), useCallback: fn => fn,
    }
    const load = ({ factory }) => factory(id => id === 'react' ? react : null).apply({
      effect: cb => cb(), slots: { register: (_slot, component) => { card = component } },
    })
    runInNewContext(client, { window: { __ModuleLoader__: { load } } })
    assert.match(card({ view: 'summary' }), expected)
  }
})

test('中英文插件说明和面板均指明辅助功能、录屏和解锁条件', () => {
  const panel = fs.readFileSync(new URL('../plugin/client.js', import.meta.url),'utf8')
  for (const [lang,access,screen,unlock] of [
    ['zh', /辅助功能/, /屏幕录制可选/, /解锁/],
    ['en', /Accessibility/, /Screen Recording is optional/, /Unlock/],
  ]) {
    const { meta } = JSON.parse(fs.readFileSync(new URL('../plugin/locale/'+lang+'.json', import.meta.url),'utf8'))
    for (const condition of [access,screen,unlock]) assert.match(meta.description,condition)
    assert.ok(panel.split('\n').some(line => line.includes('axHint:') && access.test(line) && unlock.test(line)))
  }
})
