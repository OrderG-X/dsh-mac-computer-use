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
const { overlayState, stopOverlay, readConfig, clearOverlayPid, recordOverlayPid, ENGINE_FEATURES } = await import('../plugin/setup.js')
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

test('引擎增强清单为 9 项，缺任何一项设置页都提示引擎可更新', async () => {
  assert.deepEqual(ENGINE_FEATURES, ['window-shot', 'serve-v3', 'wait-v1', 'batch-v1', 'input-v1', 'verify-v1', 'drill-v1', 'winstate-v1', 'captions-v1'])
  if (process.platform !== 'darwin') return
  for (const missing of ENGINE_FEATURES) {
    process.env.DSH_TEST_FEATURES = '-' + missing
    try { assert.deepEqual((await request()).body.bin, { source: 'env', outdated: true }, missing) }
    finally { delete process.env.DSH_TEST_FEATURES }
  }
  process.env.DSH_TEST_OLD = '1'
  try { assert.deepEqual((await request()).body.bin, { source: 'env', outdated: true }) } finally { delete process.env.DSH_TEST_OLD }
  assert.deepEqual((await request()).body.bin, { source: 'env', outdated: false })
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

test('demo 走宿主身份及来源鉴权，并发请求返回 409，完成和异常都释放锁', async () => {
  const original = route
  let entered, release, count = 0
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const result = {ok:true,mode:'readonly',app:'Calculator'}
  route = {...route, handler:panelHandler({origin,connection:() => connection,runDemo:async () => {
    count++; entered(); await gate
    if (count === 2) throw Object.assign(new Error('sensitive fixture'),{code:'AX_DENIED'})
    return result
  }})}
  try {
    const body = {action:'demo'}
    assert.equal((await request('POST',body)).status,403)
    connection = {requestRejection:() => 401}
    assert.equal((await request('POST',body)).status,401)
    peer = {principal:{kind:'agent'}}
    assert.equal((await request('POST',body)).status,403)
    peer = owner
    assert.equal((await request('POST',body,{origin:'https://elsewhere.invalid'})).status,403)
    assert.equal(count,0)
    const first = request('POST',body)
    await started
    const busy = await request('POST',body)
    assert.equal(busy.status,409)
    assert.equal(busy.body.demo.code,'DEMO_BUSY')
    assert.equal(count,1)
    release()
    assert.deepEqual((await first).body,{demo:result})
    const failed = await request('POST',body)
    assert.deepEqual(failed.body,{demo:{ok:false,code:'AX_DENIED',error:'请开启辅助功能'}})
    peer = undefined
    connection = {requestRejection:() => null}
    assert.deepEqual((await request('POST',body)).body,{demo:result})
  } finally { release(); connection = peer = undefined; route = original }
})

test('计算器演示执行真实分支：现有进程和不完整键盘零点击，逐键 AX 投递且零截图', async () => {
  const {calculatorDemo} = await import('../plugin/demo.js')
  async function simulate({running=false, missing=false, reused=false, stale=false, partial=false, status={}}={}) {
    const sent = [], cmds = []
    const request = async q => {
      sent.push(q)
      if (q.op === 'status') return {sessionState:'unlocked',accessibility:true,caps:['batch-v1'],...status}
      if (q.op === 'winlist') return {windows:[{pid:37,windowId:45}]}
      if (q.op === 'act') return {text:'done'}
      assert.equal(q.op,'observe')
      assert.equal(q.axOnly,true)
      assert.equal(q.captions,true)
      return {snapshotId:'demo1',windowSize:{width:320,height:480},pixelScale:2,elements:17,textChars:317,
        buttons:(missing ? ['7','Add','8','8','='] : ['7','Add','8','=']).map((name,i)=>({name,ref:'r'+i})),displayRef:'r-display',showsFifteen:q.demoResult && (!q.demoButtons || stale),partial:!q.demoButtons && partial}
    }
    const command = async args => {
      cmds.push(args)
      if (args[0] === 'apps') return running ? '*37\tCalculator\tcom.apple.calculator\n' : ''
      assert.deepEqual(args,['launch','com.apple.calculator','--demo'])
      return (reused ? 'readonly' : 'interactive')+' pid=37'
    }
    return {demo:await calculatorDemo(request,command),sent,cmds}
  }
  for (const opts of [{running:true},{missing:true},{reused:true},{}]) {
    const {demo,sent,cmds} = await simulate(opts)
    assert.deepEqual(Object.keys(demo).sort(),
      'ok mode app windowId windowSize elements textChars approxAxTokens approxVisionTokens elapsedMs screenshots steps resultText'.split(' ').sort())
    assert.equal(demo.screenshots,0)
    assert.equal(demo.approxAxTokens,80)
    assert.equal(demo.approxVisionTokens,765)
    assert.equal(demo.elements,17)
    assert.ok(demo.steps.every(s=>typeof s.action==='string' && s.elapsedMs >= 0 && typeof s.result === 'string'))
    assert.ok(demo.elapsedMs>=0)
    const presses = sent.filter(q=>q.op==='act')
    if (opts.running || opts.missing || opts.reused) {
      assert.equal(demo.mode,'readonly')
      assert.equal(presses.length,0)
      if (opts.running) assert.equal(cmds.length,1)
    } else {
      assert.equal(demo.mode,'interactive')
      assert.deepEqual(presses.map(q=>q.ref),['r0','r1','r2','r3'])
      assert.ok(presses.every(q=>q.axOnly && q.noCursor && q.windowId===45 && q.snapshotId==='demo1'))
      assert.equal(sent.at(-1).demoDisplayRef,'r-display')
      assert.match(demo.resultText,/15/)
    }
  }
  for (const opts of [{stale:true},{partial:true}]) {
    const {demo, sent} = await simulate(opts)
    assert.equal(sent.find(q=>q.op==='observe').demoResult,true)
    assert.doesNotMatch(demo.resultText,/15/)
    assert.doesNotMatch(demo.steps.at(-1).result,/15/)
  }
  await assert.rejects(simulate({status:{sessionState:'locked'}}),{code:'SESSION_LOCKED'})
  await assert.rejects(simulate({status:{accessibility:false}}),{code:'AX_DENIED'})
})

// ── 「30 秒试一下」前端：挂载真实设置卡，用带状态的 React 替身逐次渲染并点击 ──────────
const CJK = /[㐀-鿿＀-￯　-〿]/
const ready = { platform: 'darwin', bin: { source: 'bundled', outdated: false }, perms: { ax: true, screen: false, sessionState: 'unlocked' }, windows: 3, showCursor: true, overlay: { installed: true, running: false } }
const sampleDemo = {
  ok: true, mode: 'readonly', app: 'Calculator', windowId: 41554, windowSize: { width: 230, height: 408 },
  elements: 29, textChars: 2252, approxAxTokens: 563, approxVisionTokens: 255, elapsedMs: 198, screenshots: 0,
  steps: [
    { action: 'status', elapsedMs: 24, result: '已完成' }, { action: 'apps', elapsedMs: 17, result: '计算器已运行' },
    { action: 'window', elapsedMs: 33, result: '已完成' }, { action: 'observe', elapsedMs: 124, result: '29 个 AX 条目' },
  ],
  resultText: '已只读观察计算器，保留当前计算。',
}
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

function mountCard({ state = ready, lang = 'zh', fetch = () => { throw Error('unexpected fetch') }, navigator } = {}) {
  const client = fs.readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8')
  const slots = [{ ...state }]
  let i = 0, card, dicts
  const react = {
    createElement(type, props, ...children) {
      props = props || {}
      if (typeof type === 'function') return type({ ...props, children: children.length > 1 ? children : children[0] })
      return { type, props, children: children.flat(Infinity) }
    },
    useState(init) {
      const k = i++
      if (!(k in slots)) slots[k] = init
      return [slots[k], v => { slots[k] = typeof v === 'function' ? v(slots[k]) : v }]
    },
    useRef(init) { const k = i++; if (!(k in slots)) slots[k] = { current: init }; return slots[k] },
    useCallback: fn => (i++, fn), useEffect() { i++ },
  }
  const load = ({ factory }) => factory(id => id === 'react' ? react : null).apply({
    effect: cb => cb(), slots: { register: (_slot, component) => { card = component } },
    locale: { register: (_ns, d) => { dicts = d }, bind: () => k => dicts[lang][k] ?? k },
  })
  runInNewContext(client, { window: { __ModuleLoader__: { load } }, fetch, navigator, setInterval() {}, setTimeout, clearTimeout })
  const render = () => { i = 0; return card({ view: 'page' }) }
  return { render, dicts: () => dicts }
}
const textOf = n => n == null || typeof n === 'boolean' ? '' : typeof n !== 'object' ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : textOf(n.children)
function findAll(n, pred, out = []) {
  if (Array.isArray(n)) n.forEach(c => findAll(c, pred, out))
  else if (n && typeof n === 'object') { if (pred(n)) out.push(n); findAll(n.children, pred, out) }
  return out
}
const button = (tree, re) => findAll(tree, n => n.type === 'button' && re.test(textOf(n)))[0]
const demoCard = tree => findAll(tree, n => /\bdcu-demo\b/.test(n.props.className || ''))[0]

test('「30 秒试一下」只在引擎就绪时出现；缺辅助功能只弱提示，锁屏、旧引擎、未装和非 macOS 不打扰', () => {
  const on = demoCard(mountCard().render())
  assert.ok(on)
  assert.match(textOf(on), /30 秒试一下/)
  assert.ok(button(on, /^试一下$/))
  const hint = demoCard(mountCard({ state: { ...ready, perms: { ax: false, screen: false, sessionState: 'unlocked' } } }).render())
  assert.equal(hint.props['data-state'], 'hint')
  assert.match(textOf(hint), /辅助功能/)
  assert.equal(findAll(hint, n => n.type === 'button').length, 0)
  for (const state of [
    { ...ready, perms: { ax: true, sessionState: 'locked' } }, { ...ready, bin: { source: 'bundled', outdated: true } },
    { ...ready, bin: null }, { ...ready, windows: null }, { platform: 'linux', showCursor: true },
  ]) assert.equal(demoCard(mountCard({ state }).render()), undefined, JSON.stringify(state))
})

for (const lang of ['zh', 'en']) test(`演示成功（${lang}）：点击即进入运行态并防连点，结果卡给出结论、模式、真实指标、步骤和可复制提示词`, async () => {
  const sent = [], copiedTexts = []
  let respond
  const fetch = (url, options) => {
    assert.equal(url, PANEL_ROUTE)
    assert.equal(options.credentials, 'same-origin')
    sent.push(JSON.parse(options.body))
    return new Promise(resolve => { respond = resolve })
  }
  const navigator = { clipboard: { writeText: async text => { copiedTexts.push(text) } } }
  const { render, dicts } = mountCard({ lang, fetch, navigator })
  const t = k => dicts()[lang][k]
  const pending = button(demoCard(render()), new RegExp('^' + t('demoTry') + '$')).props.onClick()

  let tree = render()
  const runningBtn = button(demoCard(tree), new RegExp(t('demoRunning')))
  assert.equal(runningBtn.props.disabled, true)
  assert.equal(demoCard(tree).props['aria-busy'], 'true')
  assert.ok(findAll(tree, n => n.props.role === 'progressbar').length)
  runningBtn.props.onClick()
  assert.deepEqual(sent, [{ action: 'demo' }])
  // 其它开关不受演示影响
  assert.equal(findAll(tree, n => n.props.role === 'switch')[0].props.disabled, false)

  respond(reply(200, { demo: sampleDemo }))
  await pending
  tree = render()
  const card = demoCard(tree), text = textOf(card)
  assert.equal(card.props['data-state'], 'done')
  for (const part of [t('demoResReadonly'), t('demoModeReadonly'), t('demoHintReadonly'), '198 ms', '29', '≈563', '≈255', t('demoTokenNote'),
    t('demoActStatus'), t('demoActApps'), t('demoActObserve'), t('demoStepAlready'), t('demoStepItems').replace('%n', 29), '124 ms', t('demoPrompt')]) {
    assert.ok(text.includes(part), part)
  }
  const tiles = findAll(card, n => n.props.className === 'dcu-metric')
  assert.equal(tiles.length, 4)
  assert.equal(tiles[0].props['data-accent'], 'ok')
  assert.equal(textOf(tiles[0].children[0]), '0')
  assert.equal(findAll(card, n => n.type === 'li').length, 4)
  if (lang === 'en') assert.doesNotMatch(text, CJK)

  await button(card, new RegExp('^' + t('demoCopy') + '$')).props.onClick()
  assert.deepEqual(copiedTexts, [t('demoPrompt')])
  assert.ok(button(demoCard(render()), new RegExp('^' + t('demoCopied') + '$')))

  button(demoCard(render()), new RegExp('^' + t('demoCollapse') + '$')).props.onClick()
  tree = render()
  assert.equal(demoCard(tree).props['data-state'], 'idle')
  assert.ok(!textOf(tree).includes(t('demoPrompt')))
  assert.equal(findAll(tree, n => n.props.className === 'dcu-metric').length, 0)
})

test('演示真实按键：回读 15 的结论与「后台实操」徽章；缺失的指标不补假值', async () => {
  const interactive = { ...sampleDemo, mode: 'interactive', approxVisionTokens: undefined, resultText: '已按 7 + 8 =，窗口回读到 15。',
    steps: [{ action: 'press +', elapsedMs: 9, result: 'AX 已接受按键' }, { action: 'observe result', elapsedMs: 30, result: '回读到 15' }] }
  const { render, dicts } = mountCard({ fetch: async () => reply(200, { demo: interactive }) })
  await button(demoCard(render()), /^试一下$/).props.onClick()
  const card = demoCard(render()), text = textOf(card), zh = dicts().zh
  for (const part of [zh.demoResPressed15, zh.demoModeInteractive, zh.demoTokenNoteText, '按 +', zh.demoActReadback, zh.demoStepSaw15]) assert.ok(text.includes(part), part)
  assert.equal(findAll(card, n => n.props['data-mode'] === 'interactive').length, 1)
  assert.equal(findAll(card, n => n.type === 'small').length, 0)
  assert.ok(!text.includes(zh.demoTokenNote))
})

test('步骤耗时只展示有限数字，保留实测零毫秒', async () => {
  const steps = [undefined, null, NaN, Infinity, '0', 0, 12].map(elapsedMs => ({action:'status',elapsedMs}))
  const {render} = mountCard({fetch:async () => reply(200,{demo:{...sampleDemo,steps}})})
  await button(demoCard(render()), /^试一下$/).props.onClick()
  const labels = findAll(demoCard(render()), n => n.props.className === 'dcu-step-ms')
  assert.deepEqual(Array.from(labels, textOf), ['0 ms','12 ms'])
})

test('演示失败、DEMO_BUSY 409 与网络异常给出温和恢复提示，可再试或收起，不白屏', async () => {
  for (const [lang, response, key, tone] of [
    ['zh', reply(200, { demo: { ok: false, code: 'SESSION_LOCKED', error: '请先解锁 Mac' } }), 'demoErrLocked', undefined],
    ['en', reply(200, { demo: { ok: false, code: 'AX_DENIED', error: '请开启辅助功能' } }), 'demoErrAx', undefined],
    ['zh', reply(409, { demo: { ok: false, code: 'DEMO_BUSY', error: '计算器演示正在运行' } }), 'demoErrBusy', undefined],
    ['en', reply(409, { error: 'busy', code: 'DEMO_BUSY' }), 'demoErrBusy', undefined],
    ['en', reply(200, { demo: { ok: false, code: 'STALE_REF', error: '计算器控件已变化' } }), 'demoErrCalc', undefined],
    ['zh', reply(200, { demo: { ok: false, code: 'WHATEVER', error: 'x' } }), 'demoErrGeneric', 'err'],
    ['en', reply(500, { error: 'boom' }), 'demoErrNetwork', 'err'],
    ['en', reply(200, { not: 'json-demo' }), 'demoErrNetwork', 'err'],
    ['zh', Promise.reject(new TypeError('Failed to fetch')), 'demoErrNetwork', 'err'],
  ]) {
    const posts = []
    const { render, dicts } = mountCard({ lang, fetch: (url, options) => { posts.push(JSON.parse(options.body)); return response } })
    const t = k => dicts()[lang][k]
    await button(demoCard(render()), new RegExp('^' + t('demoTry') + '$')).props.onClick()
    const card = demoCard(render())
    assert.equal(card.props['data-state'], 'error', key)
    const note = findAll(card, n => n.props.className === 'dcu-note')[0]
    assert.equal(textOf(note), t(key))
    assert.equal(note.props['data-tone'], tone, key)
    if (lang === 'en') assert.doesNotMatch(textOf(card), CJK)
    const settings = button(card, new RegExp('^' + t('openSettings') + '$'))
    assert.equal(!!settings, key === 'demoErrAx')
    assert.ok(button(card, new RegExp('^' + t('demoRetry') + '$')))
    button(card, new RegExp('^' + t('demoCollapse') + '$')).props.onClick()
    assert.equal(demoCard(render()).props['data-state'], 'idle')
    assert.deepEqual(posts, [{ action: 'demo' }])
  }
})

test('复制提示词在剪贴板不可用时如实提示，不假装成功', async () => {
  const { render, dicts } = mountCard({ fetch: async () => reply(200, { demo: sampleDemo }), navigator: { clipboard: { writeText: async () => { throw Error('denied') } } } })
  await button(demoCard(render()), /^试一下$/).props.onClick()
  await button(demoCard(render()), /^复制$/).props.onClick()
  assert.ok(button(demoCard(render()), new RegExp('^' + dicts().zh.demoCopyFailed + '$')))
})

test('中英文字典与插件说明键完全对齐，英文无中文残留，面板源码不拼 HTML、不动态执行', () => {
  const { dicts } = mountCard()
  const { zh, en } = dicts()
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const [k, v] of Object.entries(en)) {
    assert.doesNotMatch(v, CJK, k)
    assert.ok(v.trim() && zh[k].trim(), k)
    assert.deepEqual(v.match(/%[a-z]/g), zh[k].match(/%[a-z]/g), k)
  }
  const keys = o => Object.entries(o).flatMap(([k, v]) => v && typeof v === 'object' ? keys(v).map(s => k + '.' + s) : [k]).sort()
  const [zhMeta, enMeta] = ['zh', 'en'].map(l => JSON.parse(fs.readFileSync(new URL('../plugin/locale/' + l + '.json', import.meta.url), 'utf8')))
  assert.deepEqual(keys(enMeta), keys(zhMeta))
  assert.doesNotMatch(JSON.stringify(enMeta), CJK)
  const client = fs.readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(client, /innerHTML|outerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|\beval\s*\(|new\s+Function\b|document\.write/)
})
