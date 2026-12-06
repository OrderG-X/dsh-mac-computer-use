// Private engine/session for the owner-only settings demo. Never expose Calculator history.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { engineClient } from './engine-client.js'
import { findBin } from './setup.js'

const cli = promisify(execFile)
const bundle = 'com.apple.calculator'
const labels = [
  ['7','seven','七','칠'], ['+','add','plus','加','加号','加號','더하기'],
  ['8','eight','八','팔'], ['=','equals','equal','等于','等於','等号','等號','등호'],
]
const keys = ['7','+','8','=']
const error = (code, message) => Object.assign(new Error(message), {code})

// Reference high-detail estimate: fit 2048 square, scale shortest side to 768,
// count 512px tiles (85 base + 170/tile). No image or model call is made.
function visionEstimate({width,height}, scale) {
  const w = width * scale, h = height * scale
  const fit = Math.min(1,2048 / Math.max(w,h))
  const resize = Math.min(1,768 / (Math.min(w,h) * fit))
  return 85 + 170 * Math.ceil(w*fit*resize/512) * Math.ceil(h*fit*resize/512)
}

export async function calculatorDemo(request, command, signal) {
  const start = performance.now(), steps = []
  async function measure(action, fn, describe = () => "已完成") {
    signal?.throwIfAborted()
    const t = performance.now()
    const result = await fn()
    steps.push({action,elapsedMs:Math.round(performance.now()-t),result:describe(result)})
    return result
  }
  const status = await measure('status', () => request({op:'status'}))
  if (status.sessionState !== 'unlocked') throw error('SESSION_LOCKED','请先解锁 Mac')
  if (!status.accessibility) throw error('AX_DENIED','请开启辅助功能')
  if (!status.caps?.includes('batch-v1')) throw error('ENGINE_OUTDATED','请更新桌面引擎')
  const existing = await measure('apps', async () => {
    const apps = await command(['apps'])
    return apps.split('\n').map(l => l.split('\t')).find(cols => cols[2]?.trim().toLowerCase() === bundle)
  }, app => app ? '计算器已运行' : '计算器未运行')
  let pid = Number(existing?.[0].replace('*','').trim()), mayPress = false
  if (!existing) {
    const launched = await measure('launch', () => command(['launch',bundle,'--demo']))
    const match = /^(interactive|readonly) pid=(\d+)$/.exec(launched.trim())
    if (!match) throw error('LAUNCH_FAILED','未能确认计算器进程')
    pid = Number(match[2]); mayPress = match[1] === 'interactive'
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) throw error('PROCESS_EXITED','计算器进程不可用')
  const win = await measure('window', async () => {
    const deadline = performance.now()+5000
    do {
      const w = (await request({op:'winlist',pid,titles:false})).windows.find(w => w.pid === pid)
      if (w) return w
      await delay(100, undefined, {signal})
    } while (performance.now() < deadline)
    throw error('WINDOW_UNAVAILABLE','计算器没有可见窗口')
  })
  const target = {pid,windowId:win.windowId}
  const read = options => request({...target,op:'observe',mode:'ax',axOnly:true,noCursor:true,captions:true,demoMetrics:true,...options,limit:200,maxChars:16000})
  const first = await measure('observe',() => read({demoButtons:mayPress,demoResult:mayPress}), r => r.elements + ' 个 AX 条目')
  if (!first.elements || !first.windowSize?.width || !first.windowSize?.height || !Number.isFinite(first.pixelScale) ||
      !Number.isSafeInteger(first.textChars)) throw error('AX_UNAVAILABLE','无法读取计算器窗口指标')
  let mode = 'readonly', resultText = '已只读观察计算器，保留当前计算。'
  if (mayPress) {
    const refs = labels.map(names => first.buttons.filter(b => names.includes(b.name.trim().toLowerCase())))
    if (first.partial === false && refs.every(matches => matches.length === 1)) {
      mode = 'interactive'
      for (const [i, [button]] of refs.entries()) {
        await measure('press ' + keys[i], () => request({...target,op:'act',action:'press',ref:button.ref,
          snapshotId:first.snapshotId,observe:'none',axOnly:true,noCursor:true}), () => 'AX 已接受按键')
      }
      const confirmed = r => Boolean(first.displayRef && r.displayRef) && first.showsFifteen === false && r.partial === false && r.showsFifteen === true
      const end = await measure('observe result',() => read({demoResult:true,demoDisplayRef:first.displayRef}), r => confirmed(r) ? '回读到 15' : '显示值未确认')
      resultText = confirmed(end) ? '已按 7 + 8 =，窗口回读到 15。' : '已按 7 + 8 =，AX 未确认显示结果。'
    } else { resultText = '计算器按钮未能全部唯一识别，已只读观察。' }
  }
  return {ok:true, mode, app:'Calculator',windowId:win.windowId, windowSize:first.windowSize,
    elements:first.elements, textChars:first.textChars, approxAxTokens:Math.ceil(first.textChars/4),
    approxVisionTokens:visionEstimate(first.windowSize,first.pixelScale),elapsedMs:Math.round(performance.now()-start),
    screenshots:0, steps, resultText}
}

export async function runCalculatorDemo() {
  const bin = findBin()?.path
  if (!bin) throw error('ENGINE_UNAVAILABLE','未找到桌面引擎')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(),30000)
  const client = engineClient(() => ({bin,key:bin}))
  try {
    return await calculatorDemo(q => client.request(q,{signal:controller.signal}),
      async args => (await cli(bin,args,{encoding:'utf8',timeout:10000,signal:controller.signal})).stdout, controller.signal)
  } catch (e) {
    if (controller.signal.aborted) throw error('DEMO_TIMEOUT','演示已超时')
    throw e
  } finally { clearTimeout(timer); client.close() }
}
