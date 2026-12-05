// 从宿主注册入口逐个调用工具，断言替身引擎收到的完整 argv。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { bin, calls, tmp } from './test-fixture.mjs'

const { apply, windowChanges } = await import('../plugin/index.js')
const { writeConfig } = await import('../plugin/setup.js')
const tools = new Map()
const attachments = {
  saveImages: async ([image]) => {
    assert.equal(image.mediaType, 'image/png')
    assert.equal(image.data.toString(), 'mock image')
    return ['mock-attachment']
  },
}
function registerFor(platform, register, inject) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...original, value: platform })
    apply({ tools: { register }, get: (key) => key === 'attachments' ? attachments : undefined, inject })
  } finally { Object.defineProperty(process, 'platform', original) }
}
registerFor('darwin', (tool) => { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool) })
const tool = (name) => tools.get('desktop_' + name)
const run = (name, args = {}) => tool(name).execute(args)
const last = (cmd) => calls().filter(([name]) => name === cmd).at(-1)

test('macOS 注册 11 个工具及参数契约，Linux/Windows 只挂设置路由', () => {
  const required = {
    apps: [], windows: [], screenshot: [], click: ['pid'], observe: ['pid'], find_text: ['text'],
    type: ['pid', 'text'], launch: ['target'], scroll: ['pid', 'x', 'y', 'dy'],
    drag: ['pid', 'x1', 'y1', 'x2', 'y2'], key: ['pid', 'keycode'],
  }
  assert.deepEqual([...tools.keys()].sort(), Object.keys(required).map(n => 'desktop_' + n).sort())
  for (const [name, keys] of Object.entries(required)) {
    assert.equal(tool(name).parameters.type, 'object')
    assert.deepEqual(tool(name).parameters.required || [], keys)
    assert.equal(tool(name).presentCall({}).card, 'generic')
  }
  for (const platform of ['linux', 'win32']) {
    const registered = []
    let route
    registerFor(platform, (t) => registered.push(t), (_deps, cb) => cb({
      effect: fn => fn(), webServer: { register: r => { route = r } },
    }))
    assert.deepEqual(registered, [])
    assert.equal(route.auth, 'required')
  }
})

test('协议不兼容或参数无效时，拒绝操作且不下发动作', async () => {
  process.env.DSH_TEST_PROTOCOL = '1'
  try { await assert.rejects(run('apps'), /引擎版本不对/) } finally { delete process.env.DSH_TEST_PROTOCOL }
  assert.deepEqual(calls(), [['version']])
  const before = calls()
  for (const v of [0, -1, 1.5, 'invalid']) {
    await assert.rejects(run('screenshot', { maxWidth: v }), /maxWidth 要是正整数/)
    await assert.rejects(run('observe', { pid: 41, limit: v }), /limit 要是正整数/)
  }
  await assert.rejects(run('click', { pid: 41, x: 0 }), /要么给 text，要么给 x 和 y/)
  assert.deepEqual(calls(), before)
})

test('应用、窗口过滤、后台启动和 OCR 参数保留原文', async () => {
  assert.match((await run('apps')).text, /com\.apple\.finder/)
  assert.deepEqual(last('apps'), ['apps'])
  const windows = await run('windows', { filter: 'work' })
  assert.match(windows.text, /pid=41 win=53 Finder «Work» @\(-10,20\)/)
  assert.doesNotMatch(windows.text, /Notes/)
  assert.equal((await run('windows', { filter: 'other' })).text, '(没有匹配的窗口)')
  assert.deepEqual(last('winlist'), ['winlist'])
  await run('launch', { target: 'Test App' })
  assert.deepEqual(last('launch'), ['launch', 'Test App'])
  assert.match((await run('find_text', { pid: 41, text: '查询' })).text, /查询.*\(14, 21\).*0\.98/)
  assert.deepEqual(last('find'), ['find', '查询', '--pid', '41'])
  await assert.rejects(run('find_text', { text: 'missing' }), /没在屏幕上找到/)
  await assert.rejects(run('find_text', { text: 'error' }), /mock OCR error/)
})

test('截图与 observe 传窗口号、上限和输出路径，并返回可渲染附件', async () => {
  writeConfig({ showCursor: false })
  for (const [name, cmd, args, expected, text] of [
    ['screenshot', 'shot', { pid: 41 }, ['shot', '--window', '53'], /Finder.*-10,20/],
    ['screenshot', 'shot', {}, ['shot'], /主显示器/],
    ['observe', 'observe', { pid: 41, limit: 8 }, ['observe', '41', '--limit', '8', '--no-cursor'], /\[1\] Button «OK» @14,21/],
  ]) {
    const r = await run(name, args)
    const argv = last(cmd)
    const out = argv.at(-1)
    assert.deepEqual(argv, [...expected, '--out', out])
    assert.equal(path.dirname(path.dirname(out)), tmp)
    assert.equal(fs.existsSync(out), false)
    assert.match(r.text, text)
    assert.deepEqual(tool(name).output.render(args, r), [
      { type: 'text', text: r.text }, { type: 'image', attachment: 'mock-attachment' },
    ])
  }
  await assert.rejects(run('screenshot', { pid: 987 }), /没有可见窗口/)
})

test('光标开关同时作用于坐标、编号、OCR 点击、滚动和拖拽', async () => {
  for (const on of [true, false]) {
    writeConfig({ showCursor: on })
    const suffix = on ? [] : ['--no-cursor']
    const click = await run('click', { pid: 41, x: 0, y: -8, global: true })
    assert.match(click.text, /之后：窗口没变化$/)
    assert.deepEqual(last('clickat'), ['clickat', '41', '0', '-8', '--global', ...suffix])
    await run('click', { pid: 41, index: 2 })
    assert.deepEqual(last('click-index'), ['click-index', '41', '2', ...suffix])
    await run('click', { pid: 41, text: '查询' })
    assert.deepEqual(last('find'), ['find', '查询', '--pid', '41'])
    assert.deepEqual(last('clickat'), ['clickat', '41', '14', '21', ...suffix])
    await run('scroll', { pid: 41, x: 9, y: 8, dy: -3, dx: 2 })
    assert.deepEqual(last('scroll-lines'), ['scroll-lines', '41', '9', '8', '-3', '2', ...suffix])
    await run('drag', { pid: 41, x1: -9, y1: 0, x2: 11, y2: 61 })
    assert.deepEqual(last('drag'), ['drag', '41', '-9', '0', '11', '61', ...suffix])
  }
})

test('输入保留空格和换行，按键修饰键作为独立参数', async () => {
  const text = '中文 text\n第二行'
  await run('type', { pid: 41, text })
  assert.deepEqual(last('type'), ['type', '41', text])
  const key = await run('key', { pid: 41, keycode: 8, flags: ['cmd', 'shift'] })
  assert.deepEqual(last('key'), ['key', '41', '8', 'cmd', 'shift'])
  assert.deepEqual(tool('key').output.render({}, key), [{ type: 'text', text: key.text }])
  // 重装引擎后须重新核验协议。
  fs.appendFileSync(bin, '\n')
  await run('apps')
  assert.deepEqual(calls().slice(-2), [['version'], ['apps']])
})

test('动作后报告目标窗口的新增、改名、关闭，以及其它应用的弹窗', () => {
  const w = (pid, windowId, title, app = 'App') => ({ pid, windowId, title, app })
  const old = w(1, 2, 'a')
  assert.equal(windowChanges([old], [old], 1), '之后：窗口没变化')
  assert.equal(windowChanges([old], [old, w(1, 3, '存储')], 1), '之后：新开了窗口「存储」')
  assert.equal(windowChanges([old], [w(1, 2, 'b')], 1), '之后：标题「a」→「b」')
  assert.equal(windowChanges([old], [], 1), '之后：窗口「a」不见了（关了或最小化）')
  assert.equal(windowChanges([], [w(9, 5, '', 'Safari')], 1), '之后：Safari 弹出了窗口（Safari）')
  assert.equal(windowChanges([w(9, 5, 'x')], [w(9, 5, 'y')], 1), '之后：窗口没变化')
  const bar = { ...w(9, 6, '', 'Google Chrome'), width: 123, height: 22 }
  assert.equal(windowChanges([], [bar], 1), '之后：窗口没变化')
  assert.equal(windowChanges([{ ...bar, pid: 1 }], [], 1), '之后：窗口没变化')
  assert.equal(windowChanges([], [{ ...bar, width: 420, height: 260 }], 1), '之后：Google Chrome 弹出了窗口（Google Chrome）')
})
