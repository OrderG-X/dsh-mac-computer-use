// One private pipe per plugin instance. Requests are never re-sent after a disconnect.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

export function engineClient(resolveEngine) {
  let worker, disposed = false
  const fallbackSession = randomUUID()
  let serial = 0

  function stop(w, error) {
    if (w.closed) return
    w.closed = true
    w.life.abort(error)
    if (worker === w) worker = undefined
    for (const { reject, timer } of w.pending.values()) {
      clearTimeout(timer)
      reject(error)
    }
    w.pending.clear()
    w.child.stdin.end()
    const timer = setTimeout(() => {
      if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGTERM')
    }, 300)
    timer.unref()
    w.child.once('close', () => clearTimeout(timer))
  }

  function start(bin, key) {
    const child = spawn(bin, ['serve'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const w = { key, child, life: new AbortController(), pending: new Map(), tail: Promise.resolve(), closed: false }
    worker = w
    const disconnect = () => stop(w, new Error('ENGINE_DISCONNECTED：连接已断开，请重新观察；已投递动作的结果未知'))
    child.once('error', disconnect)
    child.once('close', disconnect)
    child.stdin.on('error', disconnect)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      let reply
      try { reply = JSON.parse(line) } catch { disconnect(); return }
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) { disconnect(); return }
      const call = w.pending.get(reply.id)
      if (!call) return
      clearTimeout(call.timer)
      w.pending.delete(reply.id)
      if (reply.ok) call.resolve(reply)
      else call.reject(Object.assign(new Error(reply.code + '：' + reply.error), { code: reply.code }))
    })
    // An idle service must allow its host to exit. Pipe EOF ends the Swift loop.
    child.unref()
    child.stdin.unref?.()
    child.stdout.unref?.()
    return w
  }

  // A batch reserves the same worker and session until its trailing read completes.
  async function exclusive(exec, operation) {
    const signal = exec?.signal
    signal?.throwIfAborted()
    const { bin, key } = await resolveEngine(signal)
    signal?.throwIfAborted()
    if (disposed) throw new Error('引擎已关闭')
    if (worker && worker.key !== key) stop(worker, new Error('ENGINE_CHANGED：请重新观察'))
    const w = worker || start(bin, key)
    const session = String(exec?.agent?.id ?? exec?.sessionId ?? fallbackSession)
    const live = () => {
      signal?.throwIfAborted()
      if (w.closed) throw new Error('ENGINE_DISCONNECTED：请重新观察')
    }
    const request = payload => {
      live()
      const id = ++serial
      return new Promise((resolve, reject) => {
        const timeout = payload.op === 'wait' ? (payload.timeoutMs ?? 10000) + 10000 : 30000
        const timer = setTimeout(() => stop(w, new Error('ENGINE_TIMEOUT：动作结果未知')), timeout)
        w.pending.set(id, { resolve, reject, timer })
        w.child.stdin.write(JSON.stringify({ ...payload, session, id }) + '\n', err => {
          if (err) stop(w, err)
        })
      })
    }
    let active = false, rejectQueued
    const cancelled = new Promise((_, reject) => { rejectQueued = reject })
    const abort = () => {
      if (active) stop(w, new Error('ENGINE_ABORTED：已取消，已投递动作的结果未知'))
      else rejectQueued(signal.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
    const task = w.tail.then(async () => {
      live()
      active = true
      try { return await operation(request, live, w.life.signal) } finally { active = false }
    })
    w.tail = task.catch(() => {})
    try { return await Promise.race([task, cancelled]) }
    finally { signal?.removeEventListener('abort', abort) }
  }

  return {
    exclusive,
    request(payload, exec) { return exclusive(exec, request => request(payload)) },
    close() {
      disposed = true
      if (worker) stop(worker, new Error('引擎已关闭'))
    },
  }
}
