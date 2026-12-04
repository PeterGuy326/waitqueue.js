import { createHash, randomUUID } from 'node:crypto'
import { createBotClient, inspectBotDispatch, prepareBotDispatch, sendBotDispatch } from './bot-runtime.mjs'

const STORAGE_KEY = 'bot-dispatch.v1'
const DEFAULT_LIMIT = 2
const MAX_LIMIT = 12
const MAX_OPEN = 40
const POLL_INTERVAL = 3_000
const START_TIMEOUT = 45_000
const reserved = new Set(['preparing', 'starting', 'running', 'review'])
const terminal = new Set(['finished', 'failed', 'cancelled'])
const validMachine = (id) => id === 'local' || (typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id))

function publicTask({ prompt, fence, operationId, providerItemId, ...task }) {
  return task
}

function nextJob(state, machineId) {
  const active = state.jobs.filter(({ state }) => reserved.has(state))
  return state.jobs.find((task) => {
    if (task.state !== 'queued' || (machineId && task.machineId !== machineId)) return false
    const sameMachine = active.filter(({ machineId }) => machineId === task.machineId)
    return sameMachine.length < (state.limits[task.machineId] ?? DEFAULT_LIMIT) &&
      !sameMachine.some(({ botId }) => botId === task.botId)
  })
}

export function createBotDispatcher(orca, { connect = createBotClient, onWork = () => {} } = {}) {
  let current
  let timer
  let stopped = false
  let ticking = false
  let wakeRequested = false
  const loaded = orca.storage.get(STORAGE_KEY).then((stored) => {
    if (stored && (stored.version !== 1 || !Array.isArray(stored.jobs))) throw new Error('Bot 派发记录格式无法读取。')
    current = stored ?? { version: 1, limits: {}, jobs: [], receipts: [] }
  })
  void loaded.catch(() => {})
  let tail = loaded

  function change(mutation) {
    const work = tail.then(async () => {
      await loaded
      if (stopped) return undefined
      const next = structuredClone(current)
      const result = mutation(next)
      if (result === undefined) return undefined
      const ended = next.jobs.filter(({ state }) => terminal.has(state)).slice(-30)
      next.jobs = next.jobs.filter(({ state }) => !terminal.has(state)).concat(ended)
      await orca.storage.set(STORAGE_KEY, next)
      current = next
      return result
    })
    tail = work.catch(() => {})
    return work
  }

  async function snapshot() {
    await tail
    await loaded
    return { defaultLimit: DEFAULT_LIMIT, limits: current.limits, tasks: current.jobs.map(publicTask) }
  }

  function updateWork() {
    const active = current.jobs.some(({ machineId, state }) =>
      machineId === 'local' && reserved.has(state) && state !== 'review')
    onWork(!stopped && (active || Boolean(nextJob(current, 'local'))))
  }

  const publish = () => snapshot().then((data) => {
    updateWork()
    orca.panels.post('bot.dispatch.changed', data)
  })

  function wake(delay = 0) {
    if (stopped) return
    if (ticking) {
      wakeRequested = true
      return
    }
    clearTimeout(timer)
    timer = setTimeout(() => void tick(), delay)
    timer.unref?.()
  }

  async function enqueue({ machineId, botId, prompt, requestId }) {
    if (!validMachine(machineId) || typeof botId !== 'string' || !/^[a-f0-9-]{36}$/i.test(botId) ||
      typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt, 'utf8') > 4_096) {
      throw new Error('请选择机器和 Bot，输入不超过 4 KiB 的任务。')
    }
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,96}$/.test(requestId))) {
      throw new Error('提交 ID 无效。')
    }
    const text = prompt.trim()
    const fingerprint = createHash('sha256').update(JSON.stringify([machineId, botId, text])).digest('hex')
    const id = await change((state) => {
      const prior = requestId && state.receipts.find((item) => item.key === requestId)
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error('该提交 ID 已用于其他任务。')
        return prior.id
      }
      if (state.jobs.filter(({ state }) => !terminal.has(state)).length >= MAX_OPEN) throw new Error('Bot 派发队列已满。')
      const task = {
        id: randomUUID(), machineId, botId, title: text.split(/\r?\n/, 1)[0].slice(0, 110),
        prompt: text, state: 'queued', enqueuedAt: Date.now()
      }
      state.jobs.push(task)
      if (requestId) state.receipts = [...state.receipts, { key: requestId, id: task.id, fingerprint }].slice(-128)
      return task.id
    })
    await publish()
    wake()
    return { id }
  }

  async function limit({ machineId, value }) {
    if (!validMachine(machineId) || !Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
      throw new Error('最大并发须为 1 到 12。')
    }
    await change((state) => {
      state.limits[machineId] = value
      return true
    })
    await publish()
    wake()
    return { value }
  }

  async function cancel({ id, machineId = 'local' }) {
    await update(id, (task) => {
      if (task.machineId !== machineId) throw new Error('任务不在这台机器的队列中。')
      if (task.state !== 'queued') throw new Error('只有等待派发的任务可以撤回。')
      return { state: 'cancelled' }
    })
    await publish()
    return true
  }

  async function move({ machineId, id, neighborId, direction }) {
    if (!validMachine(machineId) || (direction !== 'up' && direction !== 'down')) {
      throw new Error('等待队列排序参数无效。')
    }
    await change((state) => {
      const waiting = state.jobs.flatMap((task, index) =>
        task.machineId === machineId && task.state === 'queued' ? [index] : [])
      const position = waiting.findIndex((index) => state.jobs[index].id === id)
      const from = waiting[position]
      const to = waiting[position + (direction === 'up' ? -1 : 1)]
      if (from === undefined || to === undefined || state.jobs[to].id !== neighborId) {
        throw new Error('等待队列已变化，请按当前顺序重试。')
      }
      const task = state.jobs[from]
      state.jobs[from] = state.jobs[to]
      state.jobs[to] = task
      return true
    })
    await publish()
    wake()
    return true
  }

  function update(id, transform) {
    return change((state) => {
      const task = state.jobs.find((entry) => entry.id === id)
      if (!task) throw new Error('任务已不存在。')
      const patch = transform(task)
      if (!patch || Object.entries(patch).every(([key, value]) => task[key] === value)) return undefined
      Object.assign(task, patch)
      if (terminal.has(task.state)) {
        delete task.prompt
        task.finishedAt ??= Date.now()
      }
      return { ...task }
    })
  }

  function claim() {
    return change((state) => {
      const job = nextJob(state)
      if (!job) return undefined
      job.state = 'preparing'
      job.claimedAt = Date.now()
      return { ...job }
    })
  }

  async function dispatch(job) {
    let client
    let target
    try {
      client = await connect(job.machineId)
      target = await prepareBotDispatch(client, job.botId)
    } catch (error) {
      await update(job.id, () => ({ state: 'failed', detail: error.message }))
      return
    }
    const task = await update(job.id, () => ({ ...target, state: 'starting' }))
    if (stopped || !task) return
    try {
      const result = await sendBotDispatch(client, task)
      const entry = result.value?.submission
      if (entry?.dispatchState === 'rejected') {
        await update(job.id, () => ({ state: 'failed', detail: entry.reason || 'Orca 拒绝了发送。' }))
      } else if (entry?.providerItemId) {
        await update(job.id, () => ({ providerItemId: entry.providerItemId }))
      }
    } catch {
      // The send may have reached Orca. Keep the persisted operation ID and inspect it.
    }
  }

  async function reconcile(job) {
    if (job.state === 'preparing') {
      await update(job.id, () => ({ state: 'failed', detail: '派发准备中断，任务尚未发送。' }))
      return
    }
    let observed
    try {
      observed = await inspectBotDispatch(await connect(job.machineId), job)
    } catch {
      // A remote read failure cannot free a reservation.
    }
    if (observed?.state) {
      await update(job.id, () => ({ ...observed, detail: observed.detail ?? null }))
    } else if (job.state === 'starting' && Date.now() - job.claimedAt >= START_TIMEOUT) {
      await update(job.id, () => ({ ...observed, state: 'review', detail: '启动结果未确认，保留名额待核对。' }))
    } else if (observed) {
      await update(job.id, () => observed)
    }
  }

  async function tick() {
    ticking = true
    try {
      const state = await snapshot()
      updateWork()
      await Promise.all(state.tasks.filter(({ state }) => reserved.has(state)).map((task) => {
        const stored = current.jobs.find(({ id }) => task.id === id)
        return reconcile(stored)
      }))
      if (stopped) return
      const job = await claim()
      if (job) {
        await publish()
        if (!stopped) await dispatch(job)
      }
      await publish()
    } catch (error) {
      orca.log('warn', `Bot dispatch: ${error.message}`)
    } finally {
      ticking = false
      const delay = wakeRequested ? 0 : POLL_INTERVAL
      wakeRequested = false
      if (current?.jobs.some(({ state }) => !terminal.has(state))) wake(delay)
    }
  }

  wake()
  return { snapshot, enqueue, limit, cancel, move, stop() {
    stopped = true
    onWork(false)
    clearTimeout(timer)
  } }
}
