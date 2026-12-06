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
  assert.match((await run('status')).text,/serve-v3.*screenRecording/)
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

test('只有窗口观察说明自动 OCR，键盘工具说明主窗限制', () => {
  for (const [name,t] of tools) assert.equal(t.description.includes('自动用 OCR'), name === 'desktop_observe')
  for (const name of ['type','key']) assert.match(tool(name).description, /windowId.*当前主窗/)
})

test('CLI 写操作在启动前和执行中响应取消，仅终止对应子进程', async () => {
  writeConfig({showCursor:false})
  const args = {pid:41,windowId:53,text:'abc',target:'Example',keycode:3,x:22,y:22,dy:1,x1:21,y1:22,x2:30,y2:33}
  for (const name of ['type','key','scroll','drag','launch']) {
    const cmd = name === 'scroll' ? 'scroll-lines' : name
    const count = () => calls().filter(([op]) => op === cmd).length
    const prior = count()
    await assert.rejects(tool(name).execute(args, {signal:AbortSignal.abort()}), {name:'AbortError'})
    assert.equal(count(), prior)
    const controller = new AbortController()
    process.env.DSH_TEST_HOLD = cmd
    try {
      const pending = tool(name).execute(args, {signal:controller.signal})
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
})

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
  assert.deepEqual(last('type'),['type','41','ok','--window','53'])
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
