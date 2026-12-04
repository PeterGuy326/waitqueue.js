import { createHash, randomUUID } from 'node:crypto'

const ACTIVE = new Set(['launching', 'starting', 'running', 'review'])
const MAX_OPEN_TASKS = 30
const MAX_HISTORY = 20
const MAX_RECEIPTS = 128
const START_TIMEOUT = 90_000
const DONE_SETTLE_MS = 5_000

function finish(task, state, detail) {
  task.state = state
  task.detail = detail
  delete task.pendingDoneAt
  if (!ACTIVE.has(state)) task.finishedAt = Date.now()
  delete task.prompt
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function publicTask({ prompt, reporterHash, ...task }) {
  return task
}

/** A host-local queue. The storage adapter owns durability, and only this worker writes its key. */
export class AgentQueue {
  #state
  #tail = Promise.resolve()

  constructor({ load, save, now = Date.now }) {
    this.save = save
    this.now = now
    this.#state = load().then(async (stored) => {
      if (stored === null) return { version: 1, paused: false, tasks: [] }
      if (stored.version !== 1 || !Array.isArray(stored.tasks) || typeof stored.paused !== 'boolean') {
        throw new Error('The stored queue format is unsupported.')
      }
      const active = stored.tasks.filter((task) => ACTIVE.has(task.state) && (task.state !== 'review' || task.terminalId))
      for (const task of active) {
        // Orca terminal handles belong to the runtime that issued them.
        delete task.terminalId
        delete task.observedAt
        finish(task, 'review', 'Worker restarted before the task outcome was confirmed.')
      }
      if (active.length) await save(stored)
      return stored
    })
    void this.#state.catch(() => undefined)
  }

  #change(mutate) {
    const operation = this.#tail.then(async () => {
      const next = structuredClone(await this.#state)
      const result = mutate(next)
      if (result === undefined) return undefined

      const open = next.tasks.filter((task) => task.state === 'queued' || ACTIVE.has(task.state))
      const history = next.tasks
        .filter((task) => task.state !== 'queued' && !ACTIVE.has(task.state))
        .sort((a, b) => a.finishedAt - b.finishedAt)
      next.tasks = [...open, ...history.slice(-MAX_HISTORY)]
      await this.save(next)
      this.#state = Promise.resolve(next)
      return result
    })
    this.#tail = operation.catch(() => undefined)
    return operation
  }

  async snapshot() {
    await this.#tail
    const state = await this.#state
    return { paused: state.paused, tasks: state.tasks.map(publicTask) }
  }

  enqueue({ workspaceId, workspaceName, agent, prompt, requestId }) {
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt, 'utf8') > 4_096) {
      throw new Error('Enter a task of up to 4,096 UTF-8 bytes.')
    }
    if (!workspaceId || !workspaceName || !agent) throw new Error('Choose a workspace and an agent.')
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,96}$/.test(requestId))) {
      throw new Error('The request ID must contain 1–96 letters, digits, dots, underscores, colons, or hyphens.')
    }
    const fingerprint = requestId && hash(JSON.stringify([workspaceId, agent, prompt.trim()]))
    let replayed

    return this.#change((queue) => {
      const previous = requestId && queue.receipts?.find((receipt) => receipt.requestId === requestId)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error('The request ID already belongs to different task arguments.')
        const task = queue.tasks.find(({ id }) => id === previous.id)
        replayed = task ? publicTask(task) : { id: previous.id, state: 'archived' }
        return undefined
      }
      const open = queue.tasks.filter((task) => task.state === 'queued' || ACTIVE.has(task.state))
      if (open.length >= MAX_OPEN_TASKS) throw new Error('The queue already has 30 open tasks.')
      const task = {
        id: randomUUID(), workspaceId, workspaceName, agent,
        title: prompt.trim().split(/\r?\n/, 1)[0].slice(0, 100),
        prompt: prompt.trim(), state: 'queued', enqueuedAt: this.now(),
        ...(requestId && { reporterHash: hash(requestId) })
      }
      queue.tasks.push(task)
      if (requestId) {
        queue.receipts = [...(queue.receipts ?? []), { requestId, fingerprint, id: task.id }].slice(-MAX_RECEIPTS)
      }
      return publicTask(task)
    }).then((task) => task ?? replayed)
  }

  setPaused(paused) {
    return this.#change((queue) => {
      if (queue.paused === paused) return undefined
      queue.paused = paused
      return true
    })
  }

  claim(limit) {
    return this.#change((queue) => {
      if (queue.paused || queue.tasks.filter((task) => ACTIVE.has(task.state)).length >= limit) return undefined
      const task = queue.tasks.find((entry) => entry.state === 'queued')
      if (!task) return undefined

      task.state = 'launching'
      task.startedAt = this.now()
      return { ...task }
    })
  }

  recordLaunch(id, { terminalId, detail, rejected = false }) {
    return this.#change((queue) => {
      const task = queue.tasks.find((entry) => entry.id === id && entry.state === 'launching')
      if (!task) return undefined

      if (terminalId) {
        task.terminalId = terminalId
        finish(task, 'starting', 'Waiting for the agent to begin its first turn.')
      } else {
        finish(task, rejected ? 'failed' : 'review', detail)
      }
      return true
    })
  }

  async reportProgress({ id, requestId, completed, total }) {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 96 ||
        !Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(completed) || completed < 0 || completed > total) {
      throw new Error('Provide the submission request ID and whole-unit progress between zero and the total.')
    }
    const reporterHash = hash(requestId)
    return this.#change((queue) => {
      const task = queue.tasks.find((entry) => entry.id === id && entry.reporterHash === reporterHash)
      if (!task || task.state !== 'running') throw new Error('Progress requires a running task and its original request ID.')
      const previous = task.progress
      if (previous && previous.total !== total) throw new Error('Keep the same progress total throughout the task.')
      if (previous && completed <= previous.completed) return undefined

      const measuredAt = this.now()
      const interval = previous ? measuredAt - previous.measuredAt : 0
      const progress = { completed, total, measuredAt }
      if (previous && interval >= 1_000 && completed < total) {
        progress.estimateAt = measuredAt + (total - completed) * interval / (completed - previous.completed)
        progress.estimateUntil = measuredAt + Math.max(15_000, interval * 2)
      }
      task.progress = progress
      return true
    })
  }

  observe({ terminalId, sessionId, state, mainAgent, receivedAt }) {
    if (!terminalId || !Number.isFinite(receivedAt)) return Promise.resolve(undefined)
    return this.#change((queue) => {
      const task = queue.tasks.find((entry) => entry.terminalId === terminalId && ACTIVE.has(entry.state))
      if (!task || receivedAt < task.startedAt || receivedAt <= (task.observedAt ?? 0)) return undefined
      if (task.sessionId && sessionId && task.sessionId !== sessionId) return undefined

      const turnState = mainAgent?.state ?? state
      if (turnState === 'working' || turnState === 'blocked') {
        if (sessionId) task.sessionId = sessionId
        task.observedAt = receivedAt
        task.detail = turnState === 'blocked' ? 'Agent needs input.' : ''
        task.needsInput = turnState === 'blocked'
        delete task.pendingDoneAt
        task.state = 'running'
        return true
      }
      if (turnState !== 'done' || !task.observedAt) return undefined

      if (sessionId) task.sessionId = sessionId
      const outcome = mainAgent?.outcome
      if (outcome === 'unconfirmed') {
        task.observedAt = receivedAt
        finish(task, 'review', 'The host could not confirm how the agent stopped.')
      } else if (!outcome) {
        task.pendingDoneAt ??= receivedAt
        task.observedAt = receivedAt
      } else {
        finish(task, 'finished', outcome)
      }
      return true
    })
  }

  recordReopenedTerminal(id, sessionId, terminalId) {
    return this.#change((queue) => {
      const task = queue.tasks.find((entry) => entry.id === id && entry.sessionId === sessionId && entry.state === 'finished')
      if (!task || task.terminalId === terminalId) return undefined
      task.terminalId = terminalId
      return true
    })
  }

  reconcile(inventories, agentStatuses = new Map()) {
    return this.#change((queue) => {
      let changed = false
      for (const task of queue.tasks) {
        if (!ACTIVE.has(task.state)) continue

        const age = this.now() - task.startedAt
        const terminals = inventories.get(task.workspaceId)
        const terminalAgent = agentStatuses.get(task.workspaceId)?.get(task.terminalId)
        const confirmedDone = task.pendingDoneAt && this.now() - task.pendingDoneAt >= DONE_SETTLE_MS &&
          terminalAgent?.state === 'done' && terminalAgent.stateStartedAt >= task.startedAt &&
          (!task.sessionId || terminalAgent.sessionId === task.sessionId)
        if (confirmedDone) {
          finish(task, 'finished', 'Turn ended. No outcome reported.')
          changed = true
        } else if (task.terminalId && age > 10_000 && terminals && !terminals.has(task.terminalId)) {
          finish(task, 'finished', 'Terminal closed. Outcome unknown.')
          changed = true
        } else if (age > START_TIMEOUT && (task.state === 'starting' || task.state === 'launching')) {
          finish(task, 'review', 'No first turn observed. Check the agent terminal.')
          changed = true
        }
      }
      return changed || undefined
    })
  }

  resolve(id, state) {
    return this.#change((queue) => {
      const task = queue.tasks.find((entry) => entry.id === id && entry.state === state)
      if (!task) throw new Error('The task has already changed. Refresh the queue.')

      if (state === 'queued') finish(task, 'cancelled', 'Removed from the queue.')
      else if (state === 'review') finish(task, 'finished', 'Slot released manually. Outcome unknown.')
      else throw new Error('Only queued or unconfirmed tasks can be resolved here.')
      return true
    })
  }
}
