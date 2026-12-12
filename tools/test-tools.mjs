// 从宿主注册入口逐个调用工具，断言替身引擎收到的完整 argv。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { bin, calls, tmp } from './test-fixture.mjs'

const {runBatch} = await import('../plugin/workflows.js')
const { apply, windowChanges } = await import('../plugin/index.js')
const { writeConfig } = await import('../plugin/setup.js')
const tools = new Map()
const cleanup = []
after(() => cleanup.reverse().forEach(fn => fn?.()))
let imageSaves = 0
const attachments = {
  saveImages: async ([image]) => {
    imageSaves++
    assert.equal(image.mediaType, 'image/png')
    assert.equal(image.data.toString(), 'mock image')
    return ['mock-attachment']
  },
}
function registerFor(platform, register, inject, getAttachments = () => attachments) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...original, value: platform })
    apply({ tools: { register }, get: (key) => key === 'attachments' ? getAttachments() : undefined, effect: fn => cleanup.push(fn()), inject })
  } finally { Object.defineProperty(process, 'platform', original) }
}
registerFor('darwin', (tool) => { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool) })
const tool = (name) => tools.get('desktop_' + name)
const run = (name, args = {}) => tool(name).execute(args)
const last = (cmd) => calls().filter(([name]) => name === cmd).at(-1)
const requests = () => calls().filter(([name]) => name === 'request').map(([, q]) => q)
const lastRequest = (op) => requests().filter(q => q.op === op).at(-1)
const pick = (o, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(o, k)).map(k => [k, o[k]]))
/** 换成只有部分特性的替身引擎（改动引擎文件让插件重新探测特性），跑完恢复全特性 */
async function withFeatures(spec, fn) {
  process.env.DSH_TEST_FEATURES = spec
  fs.appendFileSync(bin, '\n')
  try { return await fn() } finally { delete process.env.DSH_TEST_FEATURES; fs.appendFileSync(bin, '\n') }
}
const ACTION_TOOLS = ['click', 'fill', 'menu', 'type', 'key', 'scroll']
const INTERNAL_FIELDS = ['id', 'ok', 'refs', 'snapshotId', 'windowChanges', 'containerRefs', 'controlDiff', 'debug']
/** 按 DSH 子集严格校验输出值：additionalProperties:false 时多一个字段都不行 */
function assertConforms(v, s, loc = '$') {
  if (s.oneOf) {
    assert.ok(s.oneOf.some(alt => { try { assertConforms(v, alt, loc); return true } catch { return false } }), loc + ' oneOf')
    return
  }
  if (s.enum) assert.ok(s.enum.includes(v), `${loc}=${JSON.stringify(v)} 不在 enum 内`)
  switch (s.type) {
    case 'object':
      assert.ok(v && typeof v === 'object' && !Array.isArray(v), loc)
      for (const k of s.required ?? []) assert.ok(Object.hasOwn(v, k), `${loc}.${k} 缺失`)
      for (const [k, x] of Object.entries(v)) {
        if (s.properties?.[k]) assertConforms(x, s.properties[k], `${loc}.${k}`)
        else assert.notEqual(s.additionalProperties, false, `${loc}.${k} 泄漏到输出`)
      }
      break
    case 'array': assert.ok(Array.isArray(v), loc); v.forEach((x, i) => assertConforms(x, s.items, `${loc}[${i}]`)); break
    case 'integer': assert.ok(Number.isSafeInteger(v), loc); break
    case 'number': assert.ok(Number.isFinite(v), loc); break
    case 'string': case 'boolean': assert.equal(typeof v, s.type, loc)
  }
}

test('macOS 注册 16 个工具及参数契约，Linux/Windows 只挂设置路由', () => {
  const required = {
    wait:['pid'], batch:['pid','steps'], status: [], menu: ['pid','path'], fill: ['pid'], apps: [], windows: [], screenshot: [], click: ['pid'], observe: ['pid'], find_text: ['text'],
    type: ['pid', 'text'], launch: ['target'], scroll: ['pid', 'x', 'y', 'dy'],
    drag: ['pid', 'x1', 'y1', 'x2', 'y2'], key: ['pid', 'keycode'],
  }
  assert.deepEqual([...tools.keys()].sort(), Object.keys(required).map(n => 'desktop_' + n).sort())
  const allowedSchemaKeys = new Set(['type','oneOf','properties','required','additionalProperties','items','enum','const','description','title','default','examples'])
  const checkSchema = (node, loc) => {
    if (!node || typeof node !== 'object') return
    for (const k of Object.keys(node)) assert.ok(allowedSchemaKeys.has(k), `${loc}.${k} 不在 DSH 支持的 JSON Schema 子集内`)
    if ('enum' in node) assert.ok('type' in node || 'oneOf' in node, `${loc}.enum 必须声明 type 或 oneOf`)
    if (node.properties) for (const [k, v] of Object.entries(node.properties)) checkSchema(v, `${loc}.properties.${k}`)
    if (node.items) checkSchema(node.items, `${loc}.items`)
    if (Array.isArray(node.oneOf)) node.oneOf.forEach((v, i) => checkSchema(v, `${loc}.oneOf[${i}]`))
  }
  for (const [name, keys] of Object.entries(required)) {
    assert.equal(tool(name).parameters.type, 'object')
    assert.deepEqual(tool(name).parameters.required || [], keys)
    assert.equal(tool(name).presentCall({}).card, 'generic')
    checkSchema(tool(name).parameters, `desktop_${name}.parameters`)
    checkSchema(tool(name).output?.schema, `desktop_${name}.output`)
  }
  // 6 个动作工具共用 actionOutput：只有白名单字段，且整棵树 additionalProperties:false
  for (const name of ACTION_TOOLS) {
    const out = tool(name).output.schema
    assert.equal(out.additionalProperties, false)
    assert.deepEqual(Object.keys(out.properties).sort(), ['activated','delivery','scroll','text','verification'])
    assert.deepEqual(out.required, ['text'])
    for (const k of ['verification','scroll']) assert.equal(out.properties[k].additionalProperties, false)
    for (const k of INTERNAL_FIELDS) assert.ok(!(k in out.properties), name + ' 输出声明了内部字段 ' + k)
  }
  const bool = { type: 'boolean' }
  for (const name of ['key','menu']) assert.deepEqual(pick(tool(name).parameters.properties.allowSystemShortcut, ['type']), bool)
  assert.deepEqual(pick(tool('windows').parameters.properties.includeHidden, ['type']), bool)
  for (const k of ['rootRef','snapshotId']) assert.equal(tool('observe').parameters.properties[k].type, 'string')
  // batch 步骤由单工具参数派生，新字段自动继承
  const stepOf = op => tool('batch').parameters.properties.steps.items.oneOf.find(alt => alt.properties.op.enum[0] === op)
  for (const op of ['key','menu']) assert.ok(stepOf(op).properties.allowSystemShortcut)
  for (const k of ['rootRef','snapshotId']) assert.ok(stepOf('observe').properties[k])
  for (const schema of [tool('observe').parameters, stepOf('observe')]) {
    assert.equal(schema.properties.captions.type, 'boolean')
    assert.ok(!schema.required.includes('captions'))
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
  assert.deepEqual(last('find'), ['find', '查询', '--all','--limit','20','--pid', '41'])
  await assert.rejects(run('find_text', { text: 'missing' }), /没在屏幕上找到/)
  await assert.rejects(run('find_text', { text: 'error' }), /mock OCR error/)
})

test('截图指定窗口、上限与输出路径，返回附件', async () => {
  writeConfig({ showCursor: false })
  for (const [args, expected, label] of [
    [{pid:41, windowId:53}, ['shot','--window','53'], /Finder/], [{}, ['shot'], /主显示器/],
  ]) {
    const r = await run('screenshot', args)
    const argv = last('shot'), out = argv.at(-1)
    assert.deepEqual(argv, [...expected, '--out', out])
    assert.equal(fs.existsSync(out), false)
    assert.match(r.text, label)
    assert.deepEqual(tool('screenshot').output.render(args, r)[1], {type:'image', attachment:'mock-attachment'})
  }
  const file = path.join(tmp, 'explicit.png')
  await run('screenshot', {windowId:53,output:file})
  assert.equal(fs.readFileSync(file,'utf8'), 'mock image')
  await assert.rejects(run('screenshot', { pid: 42, windowId:53 }), /没有可见窗口/)
})

test('默认 AX 观察不分配 PNG、不访问附件库，marks 才返回图', async () => {
  for (const get of [() => attachments, () => undefined, () => { throw Error('no attachments') }]) {
    let lookups = 0, observe
    registerFor('darwin', t => { if (t.name === 'desktop_observe') observe = t }, null, () => { lookups++; return get() })
    const before = calls().length, saves = imageSaves, files = fs.readdirSync(tmp)
    const r = await observe.execute({pid:41})
    assert.match(r.text, /source=ax/)
    assert.deepEqual(observe.output.render({},r), [{type:'text',text:r.text}])
    assert.equal(lookups,0); assert.equal(imageSaves,saves)
    assert.deepEqual(fs.readdirSync(tmp),files)
    const added = calls().slice(before)
    assert.ok(added.some(([cmd,q]) => cmd === 'request' && q.mode === 'ax' && !q.out))
    assert.ok(!added.some(([cmd]) => ['shot','windowCapture','memoryOCR'].includes(cmd)))
    const marked = await observe.execute({pid:41, mode:'marks'})
    assert.equal(lookups,1)
    assert.equal(observe.output.render({mode:"ax"},marked).length,1)
    assert.equal(observe.output.render({mode:'marks'},marked).length, marked.attachment ? 2 : 1)
    assert.ok(last('windowCapture'))
    if (!marked.attachment) assert.ok(fs.existsSync(marked.text.split('图片已保存到 ').at(-1)))
  }
})

test('截图连续超过附件额度时保留本地 PNG，输出仍可渲染', async () => {
  let saves = 0, shot
  const nativeRef = { attachmentId:'id',mediaType:'image/png',bytes:10,width:2,height:2 }
  registerFor('darwin', t => { if (t.name === 'desktop_screenshot') shot = t }, null, () => ({
    saveImages: async () => { saves++; return [nativeRef] },
  }))
  for (let i = 0; i < 7; i++) {
    const r = await shot.execute({})
    const blocks = shot.output.render({},r)
    if (i < 6) assert.deepEqual(blocks[1],{type:'image',attachment:nativeRef})
    else {
      assert.equal(blocks.length,1)
      assert.ok(fs.existsSync(r.text.split('图片已保存到 ').at(-1)))
    }
  }
  assert.equal(saves,6)
})

test('引用、窗口、会话与未经 observe 的旧 index 失效时发出零次点击', async () => {
  const inputs = () => calls().filter(([cmd]) => cmd === 'input').length
  const n = inputs()
  const isolated = {agent:{id:'other'}}
  await assert.rejects(tool('click').execute({pid:41,index:1}, isolated), /STALE_REF/)
  await run('observe',{pid:41})
  for (const params of [{ref:'r999'}, {index:1,windowId:78}, {ref:'r1',snapshotId:'invalid'}]) {
    await assert.rejects(run('click',{pid:41,...params}), /STALE_REF/)
  }
  assert.equal(inputs(), n)
  await run('click',{pid:41,index:1})
  assert.equal(inputs(),n+1)
})

test('status、fill、菜单、脱敏、锁屏、稀疏 OCR、同名 OCR', async () => {
  assert.match((await run('status')).text,/serve-v3.*captions-v1.*screenRecording/)
  const fill = await run('fill',{pid:41,ref:'r2',value:'example'})
  assert.match(fill.text,/\[\+\][\s\S]*\[~\].*••••[\s\S]*\[-\]/)
  assert.doesNotMatch(fill.text,/example/)
  await run('fill',{pid:41,index:2,clear:true})
  assert.equal(last('request')[1].value,'')
  await run('menu',{pid:41,path:['File','Save As...']})
  assert.deepEqual(last('menuAction')[1],['File','Save As...'])
  await assert.rejects(run('observe',{pid:99}),/SESSION_LOCKED/)
  const sparse = await run('observe',{pid:55})
  assert.match(sparse.text,/source=ocr/)
  assert.equal(tool('observe').output.render({},sparse).length,1)
  const found = await run('find_text',{pid:41,windowId:53,text:'duplicate',limit:2})
  assert.match(found.text,/0.99[\s\S]*0.98/)
  const before = calls().filter(([cmd]) => cmd === 'input').length
  await assert.rejects(run('click',{pid:41,text:'duplicate'}),/多个位置/)
  assert.equal(calls().filter(([cmd]) => cmd === 'input').length,before)
})

test('光标开关作用于坐标、编号、OCR 点击、滚动和拖拽', async () => {
  for (const on of [true, false]) {
    writeConfig({ showCursor: on })
    const suffix = on ? [] : ['--no-cursor']
    await run('click', {pid:41,x:0,y:21,global:true})
    assert.equal(last('request')[1].global,true)
    await run('observe', {pid:41})
    await run('click', {pid:41,index:2})
    assert.equal(last('request')[1].noCursor,!on)
    await run('click', {pid:41,text:'查询'})
    assert.deepEqual(last('find'),['find','查询','--all','--limit','2','--pid','41','--window','53'])
    await run('scroll', {pid:41,x:9,y:8,dy:-3,dx:2})
    assert.deepEqual(pick(lastRequest('input'), ['kind','pid','x','y','dy','dx','settleMs','noCursor']),
      {kind:'scroll',pid:41,x:9,y:8,dy:-3,dx:2,settleMs:300,noCursor:!on})
    await withFeatures('-input-v1', () => run('scroll', {pid:41,x:9,y:8,dy:-3,dx:2}))
    assert.deepEqual(last('scroll-lines'), ['scroll-lines','41','9','8','-3','2',...suffix])
    await run('drag', {pid:41,x1:-9,y1:0,x2:11,y2:61})
    assert.deepEqual(last('drag'), ['drag','41','-9','0','11','61',...suffix])
  }
})

test('已发送的写操作断线不重放，重启后旧快照失效，旧引擎安全报错', async () => {
  await run('observe',{pid:41})
  const n = calls().filter(([cmd]) => cmd === 'input').length
  await assert.rejects(run('fill',{pid:41,ref:'r2',value:'disconnect-test'}), /ENGINE_DISCONNECTED/)
  await assert.rejects(run('click',{pid:41,index:1}), /STALE_REF/)
  assert.equal(calls().filter(([cmd]) => cmd === 'input').length,n+1)
  process.env.DSH_TEST_OLD = '1'
  fs.appendFileSync(bin,'\n')
  try {
    await assert.rejects(run('observe',{pid:41}),/ENGINE_OUTDATED/)
    await run('screenshot', {pid:41})
    assert.deepEqual(last('shot').slice(0,3), ['shot','--pid','41'])
    await assert.rejects(run('find_text', {pid:41,text:'查询'}),/ENGINE_OUTDATED/)
    await assert.rejects(run('find_text',{pid:41,windowId:53,text:'查询'}),/ENGINE_OUTDATED/)
    await assert.rejects(run('type',{pid:41,text:'abc'}),/ENGINE_OUTDATED/)
    await assert.rejects(run('key',{pid:41,keycode:36}),/ENGINE_OUTDATED/)
    await assert.rejects(run('drag',{pid:41,x1:1,y1:2,x2:3,y2:4}),/ENGINE_OUTDATED/)
  }
  finally { delete process.env.DSH_TEST_OLD; fs.appendFileSync(bin,'\n') }
})

test('输入保留空格和换行，按键修饰键作为独立参数', async () => {
  const text = '中文 text\n第二行'
  await run('type', { pid: 41, text })
  assert.deepEqual(pick(lastRequest('input'), ['kind','pid','text']), { kind: 'type', pid: 41, text })
  const key = await run('key', { pid: 41, keycode: 8, flags: ['cmd', 'shift'] })
  assert.deepEqual(pick(lastRequest('input'), ['kind','keycode','flags']), { kind: 'key', keycode: 8, flags: ['cmd', 'shift'] })
  assert.deepEqual(tool('key').output.render({}, key), [{ type: 'text', text: key.text }])
  await withFeatures('-input-v1', async () => {
    await run('type', { pid: 41, text })
    assert.deepEqual(last('type'), ['type', '41', text])
    const legacy = await run('key', { pid: 41, keycode: 8, flags: ['cmd', 'shift'] })
    assert.deepEqual(last('key'), ['key', '41', '8', 'cmd', 'shift'])
    assert.deepEqual(tool('key').output.render({}, legacy), [{ type: 'text', text: legacy.text }])
  })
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

test('只有窗口观察说明自动 OCR，键盘工具说明主窗限制', () => {
  for (const [name,t] of tools) assert.equal(t.description.includes('自动用 OCR'), name === 'desktop_observe')
  for (const name of ['type','key']) assert.match(tool(name).description, /windowId.*当前主窗/)
})

test('CLI 写操作在启动前和执行中响应取消，仅终止对应子进程', () => withFeatures('-input-v1', async () => {
  writeConfig({showCursor:false})
  const args = {pid:41,windowId:53,text:'abc',target:'Example',keycode:3,x:22,y:22,dy:1,x1:21,y1:22,x2:30,y2:33}
  for (const name of ['type','key','scroll','drag','launch']) {
    const cmd = name === 'scroll' ? 'scroll-lines' : name
    const count = () => calls().filter(([op]) => op === cmd).length
    const prior = count()
    // desktop_key 走严格校验，不接受多余字段：每个工具只传自己声明的参数
    const own = pick(args, Object.keys(tool(name).parameters.properties))
    await assert.rejects(tool(name).execute(own, {signal:AbortSignal.abort()}), {name:'AbortError'})
    assert.equal(count(), prior)
    const controller = new AbortController()
    process.env.DSH_TEST_HOLD = cmd
    try {
      const pending = tool(name).execute(own, {signal:controller.signal})
      const deadline = Date.now() + 3000
      while (count() === prior && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
      assert.equal(count(), prior+1)
      controller.abort()
      await assert.rejects(pending, {name:'AbortError'})
      assert.match((await run('apps')).text,/Finder/)
    } finally { delete process.env.DSH_TEST_HOLD; controller.abort() }
  }
  await new Promise(r => setTimeout(r, 800))
  assert.equal(last('late-write'), undefined)
}))

test('CLI 输出和错误跨 UTF-8 分包，JSON null 回包只断开当前连接', async () => {
  assert.equal((await run('launch',{target:'split-utf8'})).text,'验证中文')
  await assert.rejects(run('launch',{target:'split-error'}), /验证中文/)
  await assert.rejects(run('observe',{pid:41,query:'null-reply'}), /ENGINE_DISCONNECTED/)
  assert.match((await run('observe',{pid:41})).text, /source=ax/)
})

test('超额 PNG 回退换行、容量和过期清理保留显式 output', async () => {
  let shot
  registerFor('darwin', t => { if (t.name === 'desktop_screenshot') shot = t }, null, () => undefined)
  const fileOf = r => r.text.match(/\n图片已保存到 (.+)$/)[1]
  const dest = path.join(tmp,'saved-by-user.png')
  assert.equal(fileOf(await shot.execute({output:dest})),dest)
  const promoted = fileOf(await shot.execute({}))
  await shot.execute({output:promoted})
  const old = fileOf(await shot.execute({}))
  const stale = new Date(Date.now()-16*60_000)
  fs.utimesSync(old,stale,stale)
  const first = fileOf(await shot.execute({}))
  assert.equal(fs.existsSync(old),false)
  let latest = first
  for (let i = 0; i < 12; i++) latest = fileOf(await shot.execute({}))
  assert.equal(fs.existsSync(first),false)
  assert.equal(fs.existsSync(latest),true)
  assert.equal(fs.readdirSync(path.dirname(latest)).length,13)
  assert.equal(fs.readFileSync(promoted,'utf8'),'mock image')
  assert.equal(fs.readFileSync(dest,'utf8'),'mock image')
})

test('等待和批处理完整预校验，坏的最后一步也不会启动引擎', async () => {
  const before = calls()
  const badWaits = [{}, {query:'q',text:'t'}, {ref:'r1'}, {ref:'r1',state:{}}, {query:' '}, {text:'abc',snapshotId:'s1'},
    {query:'q',gone:'false'}, {newWindow:false}, {newWindow:true,gone:true}, {query:'x',timeoutMs:60001},
    {ref:'r2',state:{selected:1}}, {ref:'o1',state:{enabled:true}}, {ref:'r1',state:{typo:false}}]
  for (const w of badWaits) await assert.rejects(run('wait',{pid:41,...w}),/INVALID_REQUEST/)
  for (const s of [...badWaits.map(w=>({...w,op:'wait'})), {op:'key',keycode:65536},{op:'key',keycode:2,flags:['other']},
    {op:'scroll',x:0,y:1,dy:1.5},{op:'type',text:1},{op:'click',ref:'r1',x:1,y:1},{op:'click',ref:'r1',global:true},
    {op:'click',x:1},{op:'fill',ref:'r1',clear:false},{op:'menu',path:['File',' ']},{op:'observe',mode:'wat'},
    {op:'observe',query:'q',extra:true},{op:'drag'}]) {
    await assert.rejects(run('batch',{pid:41,steps:[{op:'type',text:'never'},s]}),/INVALID_REQUEST/)
  }
  for (const steps of [[],{},Array(13).fill({op:'wait',query:'a'})]) await assert.rejects(run('batch',{pid:41,steps}),/INVALID_REQUEST/)
  assert.deepEqual(calls(),before)
})

test('批处理快照接力、单次尾随差异和提前停止', async () => {
  writeConfig({showCursor:false})
  const requests = () => calls().filter(([name]) => name === 'request').map(([,q])=>q)
  let start = requests().length
  const r = await run('batch',{pid:41,steps:[{op:'wait',text:'ready'}, {op:'fill',ref:'r2',value:'ok'}, {op:'key',keycode:36}]})
  assert.match(r.text,/3\/3 ✓ key/)
  const sent = requests().slice(start)
  assert.equal(sent.filter(q => q.op === 'observe').length,1)
  assert.equal(sent.at(-1).since,'baseline')
  const fill = sent.find(q=>q.op==='act')
  assert.match(fill.snapshotId,/^w\d+$/)
  assert.equal(fill.observe,'none')
  assert.equal(fill.windowId,53)
  for (const [s,reason] of [[{op:'wait',query:'timeout'},'WAIT_TIMEOUT'],[{op:'click',ref:'r999'},'STALE_REF'],
    [{op:'click',ref:'r88'},'DISABLED'],[{op:'click',ref:'r2',windowId:98},'WINDOW_MISMATCH'],
    [{op:'wait',query:'gated',pid:99},'SESSION_LOCKED'],
    [{op:'fill',ref:'r2',value:'popup-test'},'UNEXPECTED_WINDOW']]) {
    start = requests().length
    const reply = await run('batch',{pid:41,steps:[s,{op:'menu',path:'File > Never'}]})
    assert.match(reply.text,new RegExp(reason))
    const qs = requests().slice(start)
    assert.equal(qs.some(q=>q.op === 'menu'),false)
    assert.equal(qs.filter(q=>q.op === 'observe').length,1)
  }
  start = requests().length
  const disconnected = await run('batch',{pid:41,steps:[{op:'fill',ref:'r2',value:'disconnect-test'},{op:'menu',path:'File > Never'}]})
  assert.match(disconnected.text,/ENGINE_DISCONNECTED/)
  assert.equal(requests().slice(start).filter(q=>q.op==='act').length,1)
  assert.equal(requests().slice(start).some(q=>q.op==='menu'),false)
})

test('活动及排队中的等待均可取消，批处理不会投递后续动作', async () => {
  for (const name of ['wait','batch']) {
    const before = calls().length
    const c = new AbortController()
    const args = name === 'wait' ? {pid:41,query:'hold',timeoutMs:60000} :
      {pid:41,steps:[{op:'wait',query:'hold',timeoutMs:60000},{op:'type',text:'never'}]}
    const pending = tool(name).execute(args,{signal:c.signal})
    try {
      const end = Date.now()+3000
      while (!calls().slice(before).some(([cmd,q])=>cmd==='request' && q.op==='wait') && Date.now()<end) await new Promise(r=>setTimeout(r,10))
      assert.ok(calls().slice(before).some(([cmd,q])=>cmd==='request' && q.op==='wait'))
      const queued = new AbortController()
      const second = tool('wait').execute({pid:41,query:'never'},{signal:queued.signal})
      await new Promise(r=>setTimeout(r,20))
      queued.abort()
      await assert.rejects(second,{name:'AbortError'})
      c.abort()
      if (name === 'wait') await assert.rejects(pending,/ENGINE_ABORTED/)
      else assert.match((await pending).text,/ENGINE_ABORTED/)
      assert.equal(calls().slice(before).some(([cmd])=>cmd==='type'),false)
    } finally { c.abort() }
  }
})

test('批内各步继承目标并支持单步覆盖，none 不做尾随扫描', async () => {
  const before = calls().length
  const r = await run('batch',{pid:41,windowId:53,observe:'none',steps:[
    {op:'observe'},{op:'fill',ref:'r2',clear:true},{op:'click',text:'查询'},{op:'type',text:'ok'},
    {op:'scroll',x:15,y:22,dy:3},{op:'menu',path:['File','Open']},{op:'wait',pid:42,windowId:54,windowTitle:'opened'},
  ]})
  assert.match(r.text,/7\/7 ✓ wait/)
  const requests = calls().slice(before).filter(([name])=>name==='request').map(([,q])=>q)
  assert.equal(requests.filter(q=>q.op==='observe').length,1)
  assert.deepEqual(requests.filter(q=>q.op==='act').map(q=>[q.pid,q.windowId,q.observe]),[[41,53,'none'],[41,53,'none']])
  assert.deepEqual(requests.filter(q=>q.op==='wait').map(q=>[q.pid,q.windowId]),[[42,54]])
  assert.equal(requests.find(q=>q.op==='menu').observe,'none')
  assert.deepEqual(requests.filter(q=>q.op==='input').map(q=>pick(q,['kind','pid','windowId','text','x','y','dy','dx','settleMs'])),
    [{kind:'type',pid:41,windowId:53,text:'ok',settleMs:150},{kind:'scroll',pid:41,windowId:53,x:15,y:22,dy:3,dx:0,settleMs:150}])
  assert.ok([...requests.filter(q=>q.op==='act'), requests.find(q=>q.op==='menu')].every(q=>q.settleMs === 150))
  assert.equal(calls().slice(before).some(([cmd])=>['type','scroll-lines'].includes(cmd)),false)
  // 引擎缺 input-v1 / verify-v1 时自动降级回命令行，且不带新字段
  await withFeatures('-input-v1,-verify-v1', async () => {
    const start = calls().length
    const legacy = await run('batch',{pid:41,windowId:53,observe:'none',steps:[{op:'type',text:'ok'},{op:'menu',path:['File','Open']}]})
    assert.match(legacy.text,/2\/2 ✓ menu/)
    assert.deepEqual(last('type'),['type','41','ok','--window','53'])
    const sent = calls().slice(start).filter(([name])=>name==='request').map(([,q])=>q)
    assert.equal(sent.some(q=>q.op==='input' || 'settleMs' in q),false)
  })
})

test('llms.txt 工具列表与注册入口完全一致', () => {
  const docs = fs.readFileSync(new URL('../llms.txt', import.meta.url),'utf8')
  assert.deepEqual([...new Set(docs.match(/\bdesktop_[a-z_]+\b/g))].sort(), [...tools.keys()].sort())
})

test('U+0000 在单工具及整批任意嵌套参数内均于引擎调用前拒绝', async () => {
  const before = calls()
  for (const step of [{op:'type',text:'start\0end'}, {op:'fill',ref:'r1',value:'\0'},
    {op:'key',keycode:0,flags:['cmd\0']}, {op:'menu',path:['File','Open\0']},
    {op:'wait',ref:'r2',state:{value:'bad\0value'}}, {op:'observe',query:'\0'}]) {
    const {op,...args} = step
    await assert.rejects(run(op,{pid:41,...args}),/INVALID_REQUEST/)
    await assert.rejects(run('batch',{pid:41,steps:[{op:'type',text:'never'},step]}),/INVALID_REQUEST/)
  }
  await assert.rejects(run('launch',{target:'\0'}),/INVALID_REQUEST/)
  assert.deepEqual(calls(),before)
})

test('批次仅放行一个预期窗口，忽略后台普通窗，阻止额外窗口及同窗模态', async () => {
  const root = {pid:41,windowId:10,focused:true}
  const expected = {pid:41,windowId:11,modal:false}
  const foreign = {pid:42,windowId:12,title:'PRIVATE_OTHER_WINDOW'}
  const cases = [
    {extra:{...foreign}, pass:true},
    {extra:{...foreign,focused:true}}, {extra:{...foreign,modal:true}}, {extra:{...foreign,layer:3}},
    {expected:{...expected,layer:0,modal:true}},
    {expected:{pid:41,windowId:11}},
    {extra:{...expected,windowId:13}},
    {extra:{...foreign,layer:1}, late:true},
    {extra:{...expected,windowId:13}, late:true},
    {sheet:true}, {sheet:true, late:true}, {duringWait:true, extra:{...foreign,layer:8}},
    {badMatch:true}, {delayed:true,pass:true}, {pass:true},
  ]
  for (const c of cases) {
    let menuDone = false, guards = 0, waited = false
    const writes = []
    const request = async q => {
      if (q.op === 'batchStart') return {windowId:10}
      assert.equal(q.op,'batchGuard')
      if (menuDone) guards++
      const extraVisible = menuDone && (!c.late || guards >= 2) && (!c.duringWait || waited)
      const windows = [root]
      if (menuDone && (!c.delayed || waited)) windows.push(c.expected ?? expected)
      if (extraVisible && c.extra) windows.push(c.extra)
      return {windows,modals:extraVisible && c.sheet ? [{...root,modalId:'new-sheet'}] : []}
    }
    const execute = async step => {
      if (step.op === 'menu') menuDone = true
      if (step.op === 'wait') {
        assert.deepEqual(step.baselineWindowIds,[10])
        waited = true
        return {windowId:c.badMatch ? 14 : 11,text:'matched'}
      }
      writes.push(step.op)
      return {}
    }
    const result = await runBatch({pid:41,windowId:10,observe:'none',steps:[
      {op:'menu',path:'File > Open'}, {op:'wait',newWindow:true}, {op:'type',text:'followup'},
    ]}, request, execute)
    assert.deepEqual(writes,c.pass ? ['menu','type'] : ['menu'],JSON.stringify(c))
    if (!c.pass) assert.match(result.text,/UNEXPECTED_WINDOW：pid=\d+ windowId=\d+/)
    assert.doesNotMatch(result.text,/PRIVATE_OTHER_WINDOW/)
  }
})

test('局部回读只更新它包含的 ref，跨窗口及未绑定 ref 由引擎验证', async () => {
  const sent = []
  const view = {windows:[{pid:41,windowId:10},{pid:41,windowId:11}],modals:[]}
  const request = async q => q.op === 'batchGuard' ? view : {windowId:10}
  const execute = async step => {
    sent.push(step)
    if (step.op === 'observe') return {windowId:10,snapshotId:'full',refs:['r1','r2']}
    if (step.op === 'click') return {windowId:10,snapshotId:'local',refs:['r1']}
    return {}
  }
  await runBatch({pid:41,windowId:10,observe:'none',steps:[
    {op:'observe'}, {op:'click',ref:'r1'}, {op:'fill',ref:'r2',value:'b'}, {op:'fill',ref:'r1',value:'a'},
    {op:'fill',ref:'r2',windowId:11,value:'elsewhere'}, {op:'fill',ref:'r2',snapshotId:'explicit',value:'c'},
  ]},request,execute)
  assert.deepEqual(sent.map(s=>s.snapshotId),[undefined,'full','full','local',undefined,'explicit'])
})

test('首步等待捕获批次初始化期间已经出现的目标窗口', async () => {
  const existing = {pid:41,windowId:10}, opened = {pid:41,windowId:11,modal:false}
  let guards = 0, waits = 0
  const send = async q => q.op === 'batchStart' ? existing :
    {windows:++guards === 1 ? [existing] : [existing,opened],modals:[]}
  const result = await runBatch({pid:41,observe:'none',steps:[{op:'wait',newWindow:true}]},send, async s => {
    waits++
    assert.deepEqual(s.baselineWindowIds,[10])
    return {...opened,text:'matched'}
  })
  assert.equal(waits,1,result.text)
  assert.match(result.text,/✓ wait/)
})

test('连续两次 wait(newWindow) 不得重复认领同一扇新窗', async () => {
  const existing = {pid:41,windowId:10}, opened = {pid:41,windowId:11,modal:false}
  for (const [steps, flicker] of [
    [[{op:'menu',path:'File > New'}, {op:'wait',newWindow:true}, {op:'wait',newWindow:true}], false],
    [[{op:'wait',newWindow:true}, {op:'wait',newWindow:true}], false],
    [[{op:'wait',newWindow:true}, {op:'wait',newWindow:true}], true],
  ]) {
    let isOpen = false, guards = 0
    const baselines = [], claimedLists = []
    const send = async q => {
      if (q.op === 'batchStart') return existing
      guards++
      const visible = flicker ? (guards === 2 || guards >= 4) : isOpen
      return {windows:visible ? [existing,opened] : [existing],modals:[]}
    }
    const result = await runBatch({pid:41,windowId:10,observe:'none',steps}, send, async s => {
      if (s.op === 'menu') { isOpen = true; return {} }
      baselines.push(s.baselineWindowIds)
      claimedLists.push(s.batchWatch?.claimedWindows)
      if (!isOpen) isOpen = true
      if (s.baselineWindowIds.includes(11)) throw new Error('WAIT_TIMEOUT')
      return {...opened,text:'matched'}
    })
    assert.deepEqual(baselines, [[10], [10, 11]], JSON.stringify({steps, flicker}))
    assert.deepEqual(claimedLists, [[], [{pid:41,windowId:11}]], JSON.stringify({steps, flicker}))
    assert.match(result.text, /WAIT_TIMEOUT/)
  }
})

test('动作工具输出只透传白名单字段，零内部字段泄漏；旧引擎只回 { text }', async () => {
  await run('observe', {pid:41})
  const results = {
    click: await run('click', {pid:41,x:406,y:1}),
    fill: await run('fill', {pid:41,ref:'r2',value:'ok'}),
    menu: await run('menu', {pid:41,path:['File','Open']}),
    type: await run('type', {pid:41,text:'leak'}),
    key: await run('key', {pid:41,keycode:36}),
    scroll: await run('scroll', {pid:41,x:1,y:2,dy:9}),
  }
  for (const [name, r] of Object.entries(results)) {
    assertConforms(r, tool(name).output.schema, 'desktop_' + name)
    for (const k of INTERNAL_FIELDS) assert.ok(!(k in r), name + ' 泄漏 ' + k)
    assert.deepEqual(Object.keys(r.verification).filter(k => !['status','reason','evidence','hint'].includes(k)), [])
    assert.equal(r.verification.status, 'verified')
    assert.deepEqual(tool(name).output.render({}, r), [{type:'text', text:r.text}])
  }
  assert.deepEqual(results.scroll.scroll, {axis:'y', before:0, after:90, source:'scrollbar'})
  for (const name of ['click','type','key','scroll']) assert.deepEqual(pick(results[name], ['delivery','activated']), {delivery:'background', activated:false})
  // 单工具调用：click/fill/menu 在 verify-v1 下带 settleMs:300
  for (const op of ['act','menu']) assert.equal(lastRequest(op).settleMs, 300)
  await withFeatures('-input-v1,-verify-v1', async () => {
    await run('observe', {pid:41})
    const start = requests().length
    for (const [name, args] of [['click',{pid:41,x:1,y:2}], ['fill',{pid:41,ref:'r2',value:'ok'}], ['menu',{pid:41,path:['File','Open']}],
      ['type',{pid:41,text:'abc'}], ['key',{pid:41,keycode:36}], ['scroll',{pid:41,x:1,y:2,dy:3}]]) {
      const r = await run(name, args)
      assert.deepEqual(Object.keys(r), ['text'], name)
      assertConforms(r, tool(name).output.schema, 'legacy desktop_' + name)
    }
    const sent = requests().slice(start)
    assert.equal(sent.some(q => q.op === 'input' || 'settleMs' in q), false)
  })
})

test('type/key/scroll 有 input-v1 走 op:"input"，缺特性自动降级命令行；参数基础校验零下发', async () => {
  writeConfig({showCursor:true})
  const start = calls().length
  await run('type', {pid:41,windowId:53,text:'你好 world'})
  await run('key', {pid:41,keycode:36})
  await run('key', {pid:41,windowId:53,keycode:13,flags:['cmd'],allowSystemShortcut:false})
  await run('scroll', {pid:41,x:5,y:6,dy:-2})
  const sent = calls().slice(start).filter(([n]) => n === 'request').map(([,q]) => q).filter(q => q.op === 'input')
  const strip = ({id, session, ...q}) => q
  assert.deepEqual(sent.map(strip), [
    {op:'input',kind:'type',pid:41,windowId:53,text:'你好 world',settleMs:300,noCursor:false},
    {op:'input',kind:'key',pid:41,keycode:36,settleMs:300,noCursor:false},
    {op:'input',kind:'key',pid:41,windowId:53,keycode:13,flags:['cmd'],settleMs:300,noCursor:false},
    {op:'input',kind:'scroll',pid:41,x:5,y:6,dy:-2,dx:0,settleMs:300,noCursor:false},
  ])
  // 新路径不再走命令行，也不再前后各拍一次 winlist
  assert.equal(calls().slice(start).some(([cmd]) => ['type','key','scroll-lines','winlist'].includes(cmd)), false)
  await withFeatures('-input-v1', async () => {
    const from = calls().length
    await run('type', {pid:41,text:'abc'})
    await run('key', {pid:41,keycode:12,flags:['cmd'],allowSystemShortcut:true})
    await run('scroll', {pid:41,x:5,y:6,dy:-2})
    const added = calls().slice(from)
    assert.deepEqual(added.find(([c]) => c === 'type'), ['type','41','abc'])
    assert.deepEqual(added.find(([c]) => c === 'key'), ['key','41','12','cmd'])
    assert.deepEqual(added.find(([c]) => c === 'scroll-lines'), ['scroll-lines','41','5','6','-2'])
    assert.equal(added.some(([c, q]) => c === 'request' && q.op === 'input'), false)
  })
  const before = calls()
  for (const [name, args] of [['type',{pid:0,text:'x'}], ['type',{text:'x'}], ['type',{pid:41,windowId:-1,text:'x'}],
    ['scroll',{pid:-3,x:1,y:2,dy:1}]]) {
    await assert.rejects(run(name, args), /要是正整数/)
  }
  // desktop_key 与批内 key 步骤共用 validate()：非整数 pid 报 INVALID_REQUEST
  await assert.rejects(run('key', {pid:1.5,keycode:36}), {code:'INVALID_REQUEST'})
  assert.deepEqual(calls(), before)
})

test('op:"input" 已投递时可取消，挂起的请求以 ENGINE_ABORTED 结束', async () => {
  const c = new AbortController(), before = calls().length
  const pending = tool('type').execute({pid:41,text:'hold'}, {signal:c.signal})
  const end = Date.now() + 3000
  while (!calls().slice(before).some(([cmd,q]) => cmd === 'request' && q.op === 'input') && Date.now() < end) await new Promise(r => setTimeout(r, 10))
  c.abort()
  await assert.rejects(pending, /ENGINE_ABORTED/)
  assert.match((await run('type', {pid:41,text:'after'})).text, /已投递/)
})

test('系统快捷键护栏：⌘Q/⇧⌘Q/⌥⌘⎋/⌘H/⌥⌘H/Apple 菜单同步零调用拦截，Finder ⇧⌘⌫ 查进程表后拦截', async () => {
  const blockedKeys = [[12,['cmd']], [12,['cmd','shift']], [12,['ctrl','alt','cmd']], [53,['cmd','alt']], [53,['alt','cmd','shift']],
    [4,['cmd']], [4,['alt','cmd']], [4,['cmd','cmd']]]
  const blockedMenus = ['Apple > Shut Down…', ' apple >Restart…', ' > Log Out', ['Apple','Sleep'], [' APPLE ','About This Mac'], ['','System Settings…']]
  const before = calls()
  for (const [keycode, flags] of blockedKeys) {
    await assert.rejects(run('key', {pid:41,keycode,flags}), /^Error: SYSTEM_SHORTCUT_BLOCKED：.*allowSystemShortcut=true/)
    await assert.rejects(run('batch', {pid:41,steps:[{op:'type',text:'never'},{op:'key',keycode,flags}]}), /SYSTEM_SHORTCUT_BLOCKED/)
    await assert.rejects(run('batch', {pid:41,steps:[{op:'key',keycode,flags,allowSystemShortcut:false}]}), /SYSTEM_SHORTCUT_BLOCKED/)
  }
  for (const path of blockedMenus) {
    await assert.rejects(run('menu', {pid:41,path}), /SYSTEM_SHORTCUT_BLOCKED：默认拦截 Apple 菜单/)
    // 首段为空本会是 INVALID_REQUEST，护栏优先报 SYSTEM_SHORTCUT_BLOCKED
    await assert.rejects(run('batch', {pid:41,steps:[{op:'type',text:'never'},{op:'menu',path}]}), /SYSTEM_SHORTCUT_BLOCKED/)
  }
  assert.deepEqual(calls(), before, '静态护栏不得触发任何引擎调用')

  const finder = {keycode:51, flags:['cmd','shift']}
  for (const exec of [() => run('key', {pid:41,...finder}), () => run('key', {pid:41,keycode:51,flags:['alt','shift','cmd']}),
    () => run('batch', {pid:41,steps:[{op:'type',text:'never'},{op:'key',...finder}]}),
    () => run('batch', {pid:42,steps:[{op:'type',text:'never'},{op:'key',pid:41,...finder}]})]) {
    const start = calls().length
    await assert.rejects(exec(), /SYSTEM_SHORTCUT_BLOCKED：默认拦截 Finder 清倒废纸篓（⇧⌘⌫）/)
    const added = calls().slice(start).filter(([cmd]) => cmd !== 'version')
    assert.deepEqual(added, [['apps']], '整批零动作：只查一次进程表')
  }
  await withFeatures('-input-v1', async () => {
    const start = calls().length
    await assert.rejects(run('key', {pid:41,...finder}), /Finder 清倒废纸篓/)
    assert.equal(calls().slice(start).some(([cmd]) => cmd === 'key'), false, '旧引擎降级路径同样受保护')
  })
})

test('系统快捷键护栏放行：⌘W/⌘M/⇧⌘H/⌃⌘H/常用编辑键/非 Finder ⇧⌘⌫，allowSystemShortcut:true 覆盖', async () => {
  const allowed = [[13,['cmd']], [46,['cmd']], [4,['cmd','shift']], [4,['ctrl','cmd']], [12,[]], [12,['shift']], [53,[]], [53,['cmd']],
    ...[8,9,7,6,0,1,17,45,3,15,37].map(k => [k,['cmd']]), [51,['cmd']], [51,[]]]
  for (const [keycode, flags] of allowed) {
    const start = calls().length
    await run('key', {pid:41,keycode,flags})
    const added = calls().slice(start)
    assert.deepEqual(added.filter(([c]) => c === 'inputOp').map(([, , detail]) => detail), [[keycode, ...flags]])
    assert.equal(added.some(([c]) => c === 'apps'), false, '非 ⇧⌘⌫ 不查进程表')
  }
  let start = calls().length
  await run('key', {pid:42,keycode:51,flags:['cmd','shift']})
  assert.deepEqual(calls().slice(start).filter(([c]) => ['apps','inputOp'].includes(c)).map(([c]) => c), ['apps','inputOp'])
  await run('menu', {pid:41,path:['File','Apple Notes']})
  assert.equal('allowSystemShortcut' in lastRequest('menu'), false)
  // 显式授权：插件放行并把授权透传给引擎（引擎侧同样默认拦截）
  start = calls().length
  await run('key', {pid:41,keycode:12,flags:['cmd'],allowSystemShortcut:true})
  assert.equal(lastRequest('input').allowSystemShortcut, true)
  await run('key', {pid:41,keycode:51,flags:['cmd','shift'],allowSystemShortcut:true})
  await run('menu', {pid:41,path:'Apple > Sleep',allowSystemShortcut:true})
  assert.equal(lastRequest('menu').allowSystemShortcut, true)
  const r = await run('batch', {pid:41,observe:'none',steps:[{op:'key',keycode:4,flags:['cmd'],allowSystemShortcut:true},
    {op:'menu',path:['Apple','Lock Screen'],allowSystemShortcut:true}]})
  assert.match(r.text, /2\/2 ✓ menu/)
  const added = calls().slice(start)
  assert.equal(added.some(([c]) => c === 'apps'), false)
  assert.deepEqual(added.filter(([c]) => c === 'menuAction').map(([, p]) => p), ['Apple > Sleep', ['Apple','Lock Screen']])
  assert.equal(added.filter(([c]) => c === 'inputOp').length, 3)
})

test('captions 三态透传到 observe 和 batch，非法类型零下发，内部差异标记不出插件', async () => {
  const before = calls()
  for (const captions of [null, 0, 1, 'false', 'true', [], {}]) {
    await assert.rejects(run('observe', {pid:41, captions}), {code:'INVALID_REQUEST'})
    await assert.rejects(run('batch', {pid:41, steps:[{op:'type',text:'never'}, {op:'observe', captions}]}), {code:'INVALID_REQUEST'})
  }
  assert.deepEqual(calls(), before)
  const modes = [{}, {captions:false}, {captions:true}]
  for (const params of modes) {
    const result = await run('observe', {pid:41, ...params})
    assert.deepEqual(pick(lastRequest('observe'), ['captions']), params)
    assert.deepEqual(Object.keys(result), ['text'])
  }
  const marked = await run('observe', {pid:41, mode:'marks', captions:true})
  assert.equal(lastRequest('observe').captions, true)
  assert.ok(!('controlDiff' in marked))
  const start = requests().length
  const result = await run('batch', {pid:41, observe:'none', steps:modes.map(params => ({op:'observe', ...params}))})
  assert.match(result.text, /3\/3 ✓ observe/)
  assert.deepEqual(requests().slice(start).filter(q => q.op === 'observe').map(q => pick(q, ['captions'])), modes)
  assert.deepEqual(Object.keys(result), ['text'])
})

test('缺 captions-v1 时 true 整批预检拒绝，false 与省略均走旧默认', async () => {
  await withFeatures('-captions-v1', async () => {
    const start = requests().length
    await assert.rejects(run('observe', {pid:41, captions:true}), /ENGINE_OUTDATED.*captions-v1/)
    await assert.rejects(run('batch', {pid:41, steps:[{op:'type', text:'never'}, {op:'observe', captions:true}]}), {code:'ENGINE_OUTDATED'})
    assert.equal(requests().length, start)
    for (const params of [{}, {captions:false}]) await run('observe', {pid:41, ...params})
    const result = await run('batch', {pid:41, observe:'none', steps:[{op:'observe'}, {op:'observe', captions:false}]})
    assert.match(result.text, /2\/2 ✓ observe/)
    const sent = requests().slice(start).filter(q => q.op === 'observe')
    assert.equal(sent.length, 4)
    assert.ok(sent.every(q => !('captions' in q)))
  })
})

test('rootRef/snapshotId 校验与互斥规则在单工具和批处理里都于引擎调用前拒绝', async () => {
  const bad = [{rootRef:'o1'}, {rootRef:'r'}, {rootRef:'x5'}, {rootRef:'r5x'}, {rootRef:5}, {rootRef:'r5',diff:true}, {rootRef:'r5',diff:false},
    {rootRef:'r5',diff:'s1'}, {rootRef:'r5',scope:'focused'}, {rootRef:'r5',scope:'menu'}, {snapshotId:'s1'}, {snapshotId:'s1',diff:true},
    {rootRef:'r5',snapshotId:' '}]
  const before = calls()
  for (const params of bad) {
    await assert.rejects(run('observe', {pid:41,...params}), /INVALID_REQUEST/, JSON.stringify(params))
    await assert.rejects(run('batch', {pid:41,steps:[{op:'type',text:'never'},{op:'observe',...params}]}), /INVALID_REQUEST/, JSON.stringify(params))
  }
  assert.deepEqual(calls(), before)
})

test('rootRef 局部下钻透传、缺 drill-v1 报 ENGINE_OUTDATED 且零请求', async () => {
  const full = await run('observe', {pid:41})
  const snapshotId = full.text.match(/snapshotId=(s\d+)/)[1]
  const drilled = await run('observe', {pid:41,rootRef:'r5'})
  assert.match(drilled.text, /root=r5[\s\S]*\[r6\]/)
  assert.deepEqual(pick(lastRequest('observe'), ['rootRef','snapshotId','since']), {rootRef:'r5'})
  await run('observe', {pid:41,scope:'window',rootRef:'r8',snapshotId:drilled.text.match(/snapshotId=(s\d+)/)[1]})
  assert.deepEqual(pick(lastRequest('observe'), ['rootRef','scope']), {rootRef:'r8',scope:'window'})
  await assert.rejects(run('observe', {pid:41,rootRef:'r5',snapshotId}), /STALE_REF/)
  assert.ok(!('rootRef' in lastRequest('observe')) || lastRequest('observe').snapshotId === snapshotId)
  await withFeatures('-drill-v1', async () => {
    const start = requests().length
    await assert.rejects(run('observe', {pid:41,rootRef:'r5'}), /ENGINE_OUTDATED：请更新引擎以启用 drill-v1/)
    await assert.rejects(run('batch', {pid:41,steps:[{op:'observe'},{op:'observe',rootRef:'r5'}]}), /ENGINE_OUTDATED：请更新引擎以启用 drill-v1/)
    assert.equal(requests().length, start)
    assert.match((await run('observe', {pid:41})).text, /source=ax/)
  })
})

test('批内下钻自动接力容器 ref 所在快照，下钻出的 ref 可继续操作', async () => {
  const start = requests().length
  const r = await run('batch', {pid:41,observe:'none',steps:[{op:'observe'},{op:'observe',rootRef:'r5'},{op:'click',ref:'r6'},{op:'observe',rootRef:'r8'}]})
  assert.match(r.text, /4\/4 ✓ observe/)
  const [full, drill] = [...r.text.matchAll(/snapshotId=(s\d+)/g)].map(m => m[1])
  const sent = requests().slice(start)
  const observes = sent.filter(q => q.op === 'observe')
  assert.deepEqual(observes.map(q => pick(q, ['rootRef','snapshotId'])), [{}, {rootRef:'r5',snapshotId:full}, {rootRef:'r8',snapshotId:drill}])
  assert.equal(sent.find(q => q.op === 'act').snapshotId, drill)

  const seen = []
  const view = {windows:[{pid:41,windowId:10}],modals:[]}
  await runBatch({pid:41,windowId:10,observe:'none',steps:[{op:'observe'},{op:'observe',rootRef:'r5'},{op:'observe',rootRef:'r9'},
    {op:'observe',rootRef:'r5',snapshotId:'explicit'},{op:'observe',rootRef:'r404'}]},
  async q => q.op === 'batchGuard' ? view : {windowId:10}, async s => {
    seen.push(s.snapshotId)
    return s.rootRef ? {windowId:10,snapshotId:'drill-' + s.rootRef,refs:['r6'],containerRefs:['r9'],text:''}
      : {windowId:10,snapshotId:'full',refs:['r1'],containerRefs:['r5'],text:''}
  })
  assert.deepEqual(seen, [undefined,'full','drill-r5','explicit',undefined])
})

test('desktop_windows includeHidden 列出最小化/隐藏窗与其他空间计数，过滤同时作用，缺 winstate-v1 报 ENGINE_OUTDATED', async () => {
  const start = calls().length
  assert.equal((await run('windows', {includeHidden:true})).text, [
    'pid=41 win=53 Finder «Work» @(-10,20) 100×100',
    'pid=42 win=54 Notes «Draft» @(10,10) 200×200',
    '不可见窗口（只读，最小化/隐藏无法直接操作）：',
    'pid=42 win=55 Notes «Memo» [minimized]',
    'pid=43 win=56 Mail «Inbox» [hidden]',
    '另有 2 个窗口在其他桌面空间（不可直接操作）',
  ].join('\n'))
  assert.equal((await run('windows', {includeHidden:true,filter:'NOTES'})).text, [
    'pid=42 win=54 Notes «Draft» @(10,10) 200×200',
    '不可见窗口（只读，最小化/隐藏无法直接操作）：',
    'pid=42 win=55 Notes «Memo» [minimized]',
    '另有 2 个窗口在其他桌面空间（不可直接操作）',
  ].join('\n'))
  assert.equal((await run('windows', {includeHidden:true,filter:'inbox'})).text, [
    '(没有可见的匹配窗口)', '不可见窗口（只读，最小化/隐藏无法直接操作）：', 'pid=43 win=56 Mail «Inbox» [hidden]',
    '另有 2 个窗口在其他桌面空间（不可直接操作）',
  ].join('\n'))
  const added = calls().slice(start)
  assert.equal(added.some(([c]) => c === 'winlist'), false)
  assert.ok(added.filter(([c, q]) => c === 'request' && q.op === 'winlist').every(([, q]) => q.includeHidden === true))
  // 不传或传 false 时完全走原来的命令行 winlist
  for (const args of [{}, {includeHidden:false}]) {
    const from = calls().length
    assert.match((await run('windows', args)).text, /^pid=41 win=53 Finder «Work» @\(-10,20\) 100×100\npid=42/)
    assert.deepEqual(calls().slice(from).filter(([c]) => c !== 'version'), [['winlist']])
  }
  await withFeatures('-winstate-v1', async () => {
    const from = requests().length
    await assert.rejects(run('windows', {includeHidden:true}), /ENGINE_OUTDATED：请更新引擎以启用 winstate-v1/)
    assert.equal(requests().length, from)
    assert.match((await run('windows')).text, /Finder/)
  })
})

test('批处理强失效立刻停步，非强失效标 ⚠ 继续跑（替身引擎端到端）', async () => {
  writeConfig({showCursor:false})
  const never = {op:'menu',path:'File > Never'}
  for (const [steps, reason, hint] of [
    [[{op:'click',x:404,y:1}], 'suspected_noop', '点击后界面没有变化'],
    [[{op:'observe'},{op:'fill',ref:'r2',value:'mismatch'}], 'text_mismatch', '回读值与填写值不一致'],
    [[{op:'type',text:'mismatch'}], 'text_mismatch', '输入框内容与预期不符'],
    [[{op:'scroll',x:1,y:2,dy:7}], 'scroll_direction_mismatch', '滚动方向与预期相反'],
  ]) {
    const start = requests().length
    const r = await run('batch', {pid:41,steps:[...steps, never]})
    const n = steps.length, label = `${n}/${n + 1} `
    assert.match(r.text, new RegExp(label + '⚠ \\w+( r2)? \\(' + reason + '\\)\\n' + label + '停止：VERIFICATION_FAILED：' + reason + '：' + hint))
    const sent = requests().slice(start)
    assert.equal(sent.some(q => q.op === 'menu'), false, reason)
    assert.equal(sent.filter(q => q.op === 'observe' && q.axOnly).length, 1, '仍做尾随观察')
    assert.match(r.text, /尾随观察 \(diff\)/)
  }
  const start = requests().length
  const r = await run('batch', {pid:41,observe:'none',steps:[{op:'key',keycode:99}, {op:'scroll',x:1,y:2,dy:8}, {op:'type',text:'synthetic'},
    {op:'click',x:405,y:1}, {op:'menu',path:'Edit > Noop'}, {op:'menu',path:'File > Done'}]})
  assert.match(r.text, /1\/6 ⚠ key \(suspected_noop\)：按键后界面没有变化/)
  assert.match(r.text, /2\/6 ⚠ scroll \(scroll_no_movement\)：已经滚到底/)
  assert.match(r.text, /3\/6 ⚠ type \(synthetic_input\)/)
  assert.match(r.text, /4\/6 ⚠ click \(read_partial\)/)
  assert.match(r.text, /5\/6 ⚠ menu \(suspected_noop\)：菜单执行后界面没有变化/)
  assert.match(r.text, /6\/6 ✓ menu/)
  assert.doesNotMatch(r.text, /停止|VERIFICATION_FAILED/)
  assert.equal(requests().slice(start).filter(q => q.op === 'menu').length, 2)
})

test('runBatch 强/弱失效矩阵与 verification 回执只补足 100ms 模态观察窗', async () => {
  const view = {windows:[{pid:41,windowId:10}],modals:[]}
  const request = async q => q.op === 'batchGuard' ? view : {windowId:10}
  for (const [op, reason, strong] of [['click','suspected_noop',true], ['type','text_mismatch',true], ['fill','text_mismatch',true],
    ['scroll','scroll_direction_mismatch',true], ['key','suspected_noop',false], ['menu','suspected_noop',false], ['scroll','scroll_no_movement',false],
    ['type','synthetic_input',false], ['click','read_partial',false], ['click','text_mismatch',false], ['fill','suspected_noop',false],
    ['key','text_mismatch',false]]) {
    const done = []
    const result = await runBatch({pid:41,windowId:10,observe:'none',steps:[{op},{op:'key',keycode:36}]}, request, async s => {
      done.push(s.op)
      return s.op === op && done.length === 1 ? {text:'', verification:{status:'unverified',reason,evidence:[],hint:'看一眼'}}
        : {text:'', verification:{status:'verified',evidence:[]}}
    })
    const tag = JSON.stringify([op, reason])
    assert.deepEqual(done, strong ? [op] : [op,'key'], tag)
    assert.match(result.text, new RegExp('1/2 ⚠ ' + op + ' \\(' + reason + '\\)' + (strong ? '\\n1/2 停止：VERIFICATION_FAILED：' + reason + '：看一眼' : '：看一眼')), tag)
    if (!strong) assert.match(result.text, /2\/2 ✓ key/, tag)
  }
  const verified = {text:'', verification:{status:'verified',evidence:[]}}
  const time = async (n, settleMs, reply) => {
    const t = Date.now()
    const result = await runBatch({pid:41,windowId:10,observe:'none',steps:Array.from({length:n}, () => ({op:'key',keycode:36}))}, request,
      async () => { if (settleMs) await new Promise(r => setTimeout(r, settleMs)); return reply })
    assert.match(result.text, new RegExp(n + '/' + n + ' ✓ key'))
    return Date.now() - t
  }
  // 引擎 settle 已 ≥100ms：零额外延迟（若再固定睡 100ms，3 步要 ≥660ms）
  const slow = await time(3, 120, verified)
  assert.ok(slow >= 355 && slow < 520, '慢步骤不应再额外等 100ms：' + slow + 'ms')
  // 引擎 30ms 就返回：每步补齐到 100ms（不是 30+100），6 步约 600ms
  const fast = await time(6, 30, verified)
  assert.ok(fast >= 590 && fast < 720, '快步骤应补齐 100ms 模态观察窗：' + fast + 'ms')
  // 旧引擎（无 verification）：每个动作仍固定等 100ms
  const legacy = await time(6, 0, {text:''})
  assert.ok(legacy >= 590, '旧引擎每个动作仍等 100ms：' + legacy + 'ms')
})

test('30ms 快速验证回执（含前置 120ms OCR 准备）后 75ms 才弹出的模态框，在第二步动作前被拦下', async () => {
  for (const [prepMs, settleMs] of [[0, 30], [0, 0], [120, 30]]) {
    let modalAt = Infinity
    const done = []
    const request = async q => q.op === 'batchStart' ? {windowId:10} : {windows:[{pid:41,windowId:10,focused:true}],
      modals:Date.now() >= modalAt ? [{pid:41,windowId:10,modalId:'late-sheet'}] : []}
    const result = await runBatch({pid:41,windowId:10,observe:'none',steps:[{op:'click',text:'查询'},{op:'key',keycode:37}]}, request, async s => {
      if (!done.length && prepMs) await new Promise(r => setTimeout(r, prepMs))
      if (!done.length) modalAt = Date.now() + 75
      done.push(s.op)
      if (settleMs) await new Promise(r => setTimeout(r, settleMs))
      return {text:'', settledMs:settleMs, verification:{status:'verified',evidence:[]}}
    })
    assert.deepEqual(done, ['click'], `第二步不得发出 (prep=${prepMs}, settle=${settleMs})：` + result.text)
    assert.match(result.text, /1\/2 停止：UNEXPECTED_WINDOW：pid=41 windowId=10/)
  }
})

test('单次 desktop_key 与批内 key 共用严格校验：混入非法修饰键、越界键码、非布尔授权在查 Finder 与引擎前拒绝', async () => {
  const bad = [{keycode:4,flags:['cmd','BAD']}, {keycode:4,flags:['alt','cmd','Cmd']}, {keycode:12,flags:['CMD']},
    {keycode:51,flags:['cmd','shift','bad']}, {keycode:36,flags:['']}, {keycode:36,flags:'cmd'}, {keycode:36,flags:[1]},
    {keycode:12,flags:['cmd'],allowSystemShortcut:'true'}, {keycode:12,flags:['cmd'],allowSystemShortcut:1}, {keycode:36,allowSystemShortcut:null},
    {keycode:65536}, {keycode:-1}, {keycode:1.5}, {keycode:'36'}, {keycode:36,pid:0}, {keycode:36,pid:2147483648}, {keycode:36,pid:'41'},
    {keycode:36,windowId:0}, {keycode:36,windowId:4294967296}, {keycode:36,windowId:1.5}, {keycode:36,extra:true}]
  const before = calls()
  for (const b of bad) {
    const tag = JSON.stringify(b)
    await assert.rejects(run('key', {pid:41,...b}), {code:'INVALID_REQUEST'}, tag)
    await assert.rejects(run('batch', {pid:41,steps:[{op:'type',text:'never'},{op:'key',...b}]}), {code:'INVALID_REQUEST'}, tag)
  }
  assert.deepEqual(calls(), before, '不得查 Finder、查特性或调用引擎')
  // 所有 Node 侧护栏都带 code=SYSTEM_SHORTCUT_BLOCKED；显式 false 不算授权
  // ⌘Q 混入非法修饰键：护栏优先命中，同样零调用
  for (const args of [{keycode:12,flags:['cmd']}, {keycode:12,flags:['cmd','bad']}, {keycode:4,flags:['cmd','alt'],allowSystemShortcut:false}]) {
    await assert.rejects(run('key', {pid:41,...args}), {code:'SYSTEM_SHORTCUT_BLOCKED', message:/^SYSTEM_SHORTCUT_BLOCKED：/})
    await assert.rejects(run('batch', {pid:41,steps:[{op:'key',...args}]}), {code:'SYSTEM_SHORTCUT_BLOCKED'})
  }
  await assert.rejects(run('menu', {pid:41,path:'Apple > Restart…',allowSystemShortcut:false}), {code:'SYSTEM_SHORTCUT_BLOCKED'})
  assert.deepEqual(calls(), before)
  await assert.rejects(run('key', {pid:41,keycode:51,flags:['cmd','shift']}), {code:'SYSTEM_SHORTCUT_BLOCKED', message:/Finder 清倒废纸篓/})
  await assert.rejects(run('batch', {pid:41,steps:[{op:'key',keycode:51,flags:['shift','cmd']}]}), {code:'SYSTEM_SHORTCUT_BLOCKED'})
  // 合法的四个修饰键全组合照常投递，显式 false 不透传授权
  const start = calls().length
  await run('key', {pid:41,keycode:36,flags:['cmd','shift','alt','ctrl'],allowSystemShortcut:false})
  assert.deepEqual(calls().slice(start).filter(([c]) => c === 'inputOp').map(([, , d]) => d), [[36,'cmd','shift','alt','ctrl']])
  assert.equal('allowSystemShortcut' in lastRequest('input'), false)
})

test('desktop_menu 严格校验 pid/path/allowSystemShortcut；含全角/零宽/不换行空白的 Apple 菜单新旧引擎都被 Node 零请求拦截', async () => {
  const before = calls()
  for (const args of [{pid:0,path:['File','Open']}, {pid:'41',path:['File','Open']}, {pid:41,windowId:0,path:['File','Open']},
    {pid:41,path:['File']}, {pid:41,path:'File'}, {pid:41,path:['File',' ']}, {pid:41,path:5}, {pid:41,path:['File',5]},
    {pid:41,path:Array(13).fill('X')}, {pid:41,path:['File','Open'],allowSystemShortcut:'yes'}, {pid:41,path:['File','Open'],extra:1}, {path:['File','Open']}]) {
    await assert.rejects(run('menu', args), {code:'INVALID_REQUEST'}, JSON.stringify(args))
  }
  assert.deepEqual(calls(), before)
  const sneaky = [['　Apple','Shut Down…'], ['Ap​ple','Restart…'], '​ > Log Out', ['﻿','Sleep'],
    [' APPLE⁠','About This Mac'], ['‍','Lock Screen'], 'A‌pple　 > Restart…', ['\n\tApple\r','Sleep'], [' apple ','Sleep'], ['\u0085Apple','Sleep']]
  // '' = 新引擎（自带原生护栏）；'-input-v1' = 旧引擎，替身不拦 Apple 菜单，Node 是唯一防线
  for (const spec of ['', '-input-v1']) {
    await withFeatures(spec, async () => {
      const from = calls()
      for (const path of sneaky) {
        const tag = spec + ' ' + JSON.stringify(path)
        await assert.rejects(run('menu', {pid:41,path}), {code:'SYSTEM_SHORTCUT_BLOCKED', message:/默认拦截 Apple 菜单/}, tag)
        await assert.rejects(run('batch', {pid:41,steps:[{op:'type',text:'never'},{op:'menu',path}]}), {code:'SYSTEM_SHORTCUT_BLOCKED'}, tag)
      }
      assert.deepEqual(calls(), from, '静态护栏不得触发任何引擎调用')
      // 普通菜单在旧引擎上照常执行
      const r = await run('menu', {pid:41,path:'File > Open'})
      assert.deepEqual(last('menuAction')[1], 'File > Open')
      assert.equal(typeof r.text, 'string')
    })
  }
})

test('批内 op:"input" 显式 observe:"none"：⌘W 关闭当前窗后不因回读失败误停跨窗后续步骤', async () => {
  writeConfig({showCursor:false})
  const start = requests().length
  const r = await run('batch', {pid:41,windowId:53,observe:'none',steps:[
    {op:'key',keycode:13,flags:['cmd']}, {op:'type',pid:42,windowId:54,text:'after-close'}, {op:'scroll',pid:42,windowId:54,x:1,y:2,dy:3},
  ]})
  assert.match(r.text, /1\/3 ✓ key\n2\/3 ✓ type\n3\/3 ✓ scroll/)
  assert.doesNotMatch(r.text, /停止|WINDOW_NOT_FOUND/)
  const inputs = requests().slice(start).filter(q => q.op === 'input')
  assert.deepEqual(inputs.map(q => [q.kind, q.pid, q.windowId, q.observe, q.settleMs]),
    [['key',41,53,'none',150], ['type',42,54,'none',150], ['scroll',42,54,'none',150]])
  // 对照：替身引擎在默认 observe=diff 下确实会回读失败 —— 若不传 none 批处理会在第一步停下
  const send = q => q.op === 'batchGuard' ? {windows:[{pid:41,windowId:53}],modals:[]} : {windowId:53}
  const legacy = await runBatch({pid:41,windowId:53,observe:'none',steps:[{op:'key',keycode:13},{op:'type',text:'x'}]}, send,
    async s => s.op === 'key' ? {text:'', readError:'WINDOW_NOT_FOUND', verification:{status:'verified',evidence:[]}} : {text:''})
  assert.match(legacy.text, /1\/2 停止：WINDOW_NOT_FOUND：动作已执行，回读失败/)
})

test('input-v1 与 verify-v1 独立门控：缺 verify-v1 不下发 settleMs 只回 { text }；缺 input-v1 走命令行且 settleMs 照旧', async () => {
  writeConfig({showCursor:false})
  const actions = [['click',{pid:41,x:1,y:2}], ['fill',{pid:41,ref:'r2',value:'ok'}], ['menu',{pid:41,path:['File','Open']}],
    ['type',{pid:41,text:'abc'}], ['key',{pid:41,keycode:36}], ['scroll',{pid:41,x:1,y:2,dy:3}]]
  const batchSteps = [{op:'type',text:'ok'},{op:'key',keycode:36},{op:'scroll',x:1,y:2,dy:3},{op:'menu',path:['File','Open']},{op:'click',x:1,y:2}]
  await withFeatures('-verify-v1', async () => {
    await run('observe', {pid:41})
    const start = requests().length
    for (const [name, args] of actions) {
      const r = await run(name, args)
      assert.deepEqual(Object.keys(r), ['text'], name)
      assertConforms(r, tool(name).output.schema, 'no-verify desktop_' + name)
    }
    const batch = await run('batch', {pid:41,windowId:53,observe:'none',steps:batchSteps})
    assert.match(batch.text, /5\/5 ✓ click/)
    const sent = requests().slice(start)
    assert.equal(sent.some(q => 'settleMs' in q), false, '缺 verify-v1 不得下发 settleMs')
    const inputs = sent.filter(q => q.op === 'input')
    assert.deepEqual(inputs.map(q => [q.kind, q.observe]), [['type',undefined],['key',undefined],['scroll',undefined],['type','none'],['key','none'],['scroll','none']])
    assert.equal(calls().slice(-40).some(([c]) => ['type','key','scroll-lines'].includes(c)), false, '有 input-v1 不走命令行')
  })
  await withFeatures('-input-v1', async () => {
    await run('observe', {pid:41})
    const start = calls().length
    for (const [name, args] of actions) {
      const r = await run(name, args)
      if (['click','fill','menu'].includes(name)) assert.equal(r.verification?.status, 'verified', name)
      else assert.deepEqual(Object.keys(r), ['text'], name)
    }
    const batch = await run('batch', {pid:41,windowId:53,observe:'none',steps:batchSteps})
    assert.match(batch.text, /5\/5 ✓ click/)
    const added = calls().slice(start)
    const sent = added.filter(([c]) => c === 'request').map(([, q]) => q)
    assert.equal(sent.some(q => q.op === 'input'), false, '缺 input-v1 不得发 op:"input"（替身会报 UNKNOWN_OP）')
    assert.ok(sent.filter(q => ['act','menu'].includes(q.op)).every(q => q.settleMs > 0))
    assert.deepEqual(added.filter(([c]) => ['type','key','scroll-lines'].includes(c)).map(([c]) => c), ['type','key','scroll-lines','type','key','scroll-lines'])
  })
})

test('批内跨窗 rootRef 省略 windowId 时自动归属唯一所在窗口；同名容器 ref 冲突报错，批前容器 ref 不强填根窗，显式 windowId 优先', async () => {
  const view = {windows:[{pid:41,windowId:10},{pid:41,windowId:11}],modals:[]}
  const request = async q => q.op === 'batchGuard' ? view : {windowId:10}
  const go = async (steps, batchWindowId = 10) => {
    const seen = []
    const batchArgs = {pid:41,observe:'none',steps,...(batchWindowId != null ? {windowId:batchWindowId} : {})}
    const result = await runBatch(batchArgs, request, async s => {
      seen.push(pick(s, ['windowId','rootRef','snapshotId']))
      const windowId = s.windowId
      if (s.rootRef) return {windowId:windowId ?? 11,snapshotId:'drill-' + (windowId ?? 11) + '-' + s.rootRef,refs:['r20'],containerRefs:[],text:''}
      return {windowId,snapshotId:'full-' + windowId,refs:['r1'],containerRefs:windowId === 11 ? ['r12','r5'] : ['r5'],text:''}
    })
    return {seen, result}
  }
  // r12 只在窗口 B（11）里出现过：自动补全 B 的 windowId 与快照
  assert.deepEqual((await go([{op:'observe'},{op:'observe',windowId:11},{op:'observe',rootRef:'r12'}])).seen, [
    {windowId:10}, {windowId:11}, {windowId:11,rootRef:'r12',snapshotId:'full-11'}])
  // r5 在 A、B 都有：同名冲突显式报错，绝不向根窗下发错误请求
  const conflict = await go([{op:'observe'},{op:'observe',windowId:11},{op:'observe',rootRef:'r5'}])
  assert.equal(conflict.seen.length, 2, '冲突步骤不得下发')
  assert.match(conflict.result.text, /INVALID_REQUEST.*显式指定 windowId/)
  // 显式 windowId 永远优先；显式 snapshotId 不被覆盖
  assert.deepEqual((await go([{op:'observe'},{op:'observe',windowId:11},{op:'observe',rootRef:'r12',windowId:10}])).seen.at(-1),
    {windowId:10,rootRef:'r12'})
  assert.deepEqual((await go([{op:'observe',windowId:11},{op:'observe',rootRef:'r12',snapshotId:'explicit'}])).seen.at(-1),
    {windowId:11,rootRef:'r12',snapshotId:'explicit'})
  // 批次本身未指定 windowId 时，批前从另一扇窗拿到的容器 ref 保持 windowId 缺省，交由引擎按快照归属解析
  assert.deepEqual((await go([{op:'observe',rootRef:'r99',snapshotId:'pre-win-b'}], null)).seen,
    [{windowId:undefined,rootRef:'r99',snapshotId:'pre-win-b'}])
  // 批次显式固定了 windowId 时，未见过的容器 ref 沿用批次 windowId
  assert.deepEqual((await go([{op:'observe'},{op:'observe',rootRef:'r404'}], 10)).seen.at(-1), {windowId:10,rootRef:'r404'})
})

test('desktop_click(text)、desktop_windows、find_text、apps、screenshot 在启动前和执行中响应取消，不发出点击', async () => {
  for (const [name, args, cmd] of [['windows',{},'winlist'], ['click',{pid:41,text:'查询'},'winlist'], ['click',{pid:41,text:'查询'},'find'],
    ['find_text',{pid:41,text:'查询'},'find'], ['apps',{},'apps'], ['screenshot',{pid:41,windowId:53},'winlist'], ['screenshot',{pid:41,windowId:53},'shot']]) {
    const tag = name + ' @' + cmd
    const count = () => calls().filter(([op]) => op === cmd).length
    const clicks = () => calls().filter(([op, q]) => op === 'input' || (op === 'request' && q.op === 'act')).length
    const prior = count(), priorClicks = clicks()
    await assert.rejects(tool(name).execute(args, {signal:AbortSignal.abort()}), {name:'AbortError'}, tag)
    assert.equal(count(), prior, tag)
    const controller = new AbortController()
    process.env.DSH_TEST_HOLD = cmd
    try {
      const pending = tool(name).execute(args, {signal:controller.signal})
      const deadline = Date.now() + 3000
      while (count() === prior && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
      assert.equal(count(), prior + 1, tag)
      controller.abort()
      await assert.rejects(pending, {name:'AbortError'}, tag)
    } finally { delete process.env.DSH_TEST_HOLD; controller.abort() }
    assert.equal(clicks(), priorClicks, tag + ' 不得发出点击')
  }
  // 被取消的子进程已被终止，不会在 750ms 后补写
  await new Promise(r => setTimeout(r, 800))
  assert.equal(last('late-write'), undefined)
})
