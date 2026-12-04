import { AgentQueue } from './agent-queue.mjs'
import { createCapacityPolicy, createHostSampler } from './host-capacity.mjs'
import { startQueueBridge } from './local-bridge.mjs'
import { readOrcaFleet, readRemoteQueues } from './orca-fleet.mjs'
import { openTaskAgent } from './task-navigation.mjs'
import { registerBotBoard } from './bot-board.mjs'
import { createBotDispatcher } from './bot-dispatch.mjs'
import { routeBotDispatch } from './bot-routing.mjs'
import { preventIdleSleepForBotWork } from './bot-idle-sleep.mjs'

const STORAGE_KEY = 'agent-queue.v1'
const TICK_INTERVAL = 5_000
const INVENTORY_INTERVAL = 15_000
const HOST_IDLE_INTERVAL = 15_000
const FLEET_INTERVAL = 60_000
const REMOTE_VIEW_INTERVAL = 8_000
const AGENTS = new Set(['codex', 'claude'])
const ACTIVE_STATES = new Set(['launching', 'starting', 'running', 'review'])
const REJECTED_LAUNCH_CODES = new Set(['invalid_params', 'capability_denied', 'not_permitted'])

let stopWorker

function panelJson(value) {
  return JSON.parse(JSON.stringify(value))
}

export default function activate(orca) {
  const queue = new AgentQueue({
    load: () => orca.storage.get(STORAGE_KEY),
    save: (state) => orca.storage.set(STORAGE_KEY, state)
  })
  const sample = createHostSampler()
  const capacityPolicy = createCapacityPolicy()
  const botDispatch = createBotDispatcher(orca, { onWork: preventIdleSleepForBotWork(orca.log) })
  const botRouting = routeBotDispatch(orca, botDispatch)
  const stopBotBoard = registerBotBoard(orca, botRouting)

  let capacity = { limit: 0, reason: 'Idle' }
  let host = null
  let fleet = { status: 'loading', hosts: [] }
  let fleetInFlight = false
  let lastFleetRefresh = -Infinity
  let remoteQueues = {}
  let remoteInFlight = false
  let lastRemoteRefresh = -Infinity
  let maxConcurrency = 4
  let timer = null
  let busy = false
  let wakeRequested = false
  let stopped = false
  let pendingEvents = null
  let lastStart = -Infinity
  let lastInventory = -Infinity
  let statusBarText = ''
  let settingsChanged = true
  let bridge = null
  let bridgeStatus = 'disabled'
  let publishedHost = null
  let publishedFleet = null

  const log = (error) => orca.log('warn', `Agent queue: ${error?.code ?? 'operation failed'}`)
  const workspaces = async () => {
    const result = await orca.host.call('workspace.list')
    return result.workspaces.filter((workspace) => workspace.hostId === 'local' || workspace.hostId === null)
  }
  const workspaceChoices = async () => (await workspaces()).map(({ id, name }) => ({ id, name }))
  const view = async () => {
    const snapshot = await queue.snapshot()
    const now = Date.now()
    const tasks = snapshot.tasks.map((task) => {
      if (!task.progress) return task
      const { completed, total, estimateAt, estimateUntil } = task.progress
      const remainingMs = task.state === 'running' && !task.needsInput && estimateAt > now && estimateUntil > now
        ? estimateAt - now
        : null
      return { ...task, progress: { completed, total, remainingMs } }
    })
    const active = tasks.some((task) => ACTIVE_STATES.has(task.state))
    const waiting = tasks.some((task) => task.state === 'queued')
    return {
      ...snapshot, tasks, bridgeStatus, host, fleet, remoteQueues, maxConcurrency,
      capacity: snapshot.paused ? { limit: 0, reason: 'Paused' } : capacity,
      target: snapshot.paused ? 0 : active || waiting ? capacity.limit : null
    }
  }

  async function setExternalTools({ enabled }) {
    if (typeof enabled !== 'boolean') throw new Error('Choose whether to enable local agent tools.')
    await orca.settings.set('externalTools', enabled)
    settingsChanged = true
    wake()
  }

  async function enqueue({ workspaceId, agent, prompt, requestId }) {
    if (!AGENTS.has(agent) || typeof workspaceId !== 'string') throw new Error('Choose an available agent and workspace.')
    const workspace = (await workspaces()).find(({ id }) => id === workspaceId)
    if (!workspace) throw new Error('Choose a workspace on this computer.')
    return update(queue.enqueue({ workspaceId, workspaceName: workspace.name, agent, prompt, requestId }))
  }

  function externalTask({ id, state, agent, workspaceId, detail, progress, needsInput, enqueuedAt, startedAt, finishedAt }) {
    return { id, state, agent, workspaceId, detail, progress, needsInput, enqueuedAt, startedAt, finishedAt }
  }

  async function reportProgress(args) {
    const changed = await queue.reportProgress(args)
    if (changed) await publish()
    return { id: args.id, changed: Boolean(changed) }
  }


  const externalActions = {
    workspaces: workspaceChoices,
    async status({ id }) {
      const { fleet: _fleet, remoteQueues: _remoteQueues, ...snapshot } = await view()
      if (id === undefined) return { ...snapshot, tasks: snapshot.tasks.map(externalTask) }
      const task = snapshot.tasks.find((entry) => entry.id === id)
      if (!task) throw new Error('Task ID was not found in the current queue or history.')
      return externalTask(task)
    },
    async enqueue(args) {
      if (typeof args.requestId !== 'string' || !args.requestId) throw new Error('Provide a stable requestId for this submission.')
      return externalTask(await enqueue(args))
    },
    async cancel({ id }) {
      await update(queue.resolve(id, 'queued'))
      return { id, state: 'cancelled' }
    },
    reportProgress,
    botStatus: botRouting.snapshot,
    botLimit: botRouting.limit,
    botEnqueue(args) {
      if (!args.requestId) throw new Error('请提供稳定的提交 ID。')
      return botRouting.enqueue(args)
    },
    botCancel: botRouting.cancel,
    botMove: botRouting.move
  }

  async function refreshSettings() {
    settingsChanged = false
    let settings
    try {
      settings = await orca.settings.get()
    } catch (error) {
      settingsChanged = true
      throw error
    }
    maxConcurrency = Number.isInteger(settings.maxConcurrency) ? Math.max(1, Math.min(settings.maxConcurrency, 12)) : 4

    if (settings.externalTools !== true || stopped) {
      bridge?.close()
      bridge = null
      bridgeStatus = 'disabled'
    } else if (!bridge) {
      try {
        const opened = await startQueueBridge(externalActions, { onError: log })
        if (stopped) opened.close()
        else bridge = opened
        bridgeStatus = bridge ? 'ready' : 'disabled'
      } catch (error) {
        bridgeStatus = 'unavailable'
        log(error)
      }
    }
  }
  async function publish() {
    const snapshot = await view()
    orca.panels.post('queue.changed', panelJson(snapshot))
    if (host !== publishedHost || fleet !== publishedFleet) {
      publishedHost = host
      publishedFleet = fleet
      orca.panels.post('host.changed', panelJson({ host, fleet }))
    }
    const waiting = snapshot.tasks.filter((task) => task.state === 'queued').length
    const running = snapshot.tasks.filter((task) => ACTIVE_STATES.has(task.state)).length
    const text = `Agent queue: ${running} active · ${waiting} waiting`
    if (text !== statusBarText) {
      await orca.host.call('statusBar.update', { id: 'queue', text }).catch(log)
      statusBarText = text
    }
  }

  function refreshFleet() {
    const now = performance.now()
    if (stopped || fleetInFlight || now - lastFleetRefresh < FLEET_INTERVAL) return
    fleetInFlight = true
    lastFleetRefresh = now
    void readOrcaFleet(fleet.hosts).then((result) => {
      if (stopped) return
      fleet = result
      refreshRemoteQueues()
      return publish()
    }).catch(log).finally(() => {
      fleetInFlight = false
    })
  }

  function refreshRemoteQueues() {
    const now = performance.now()
    if (stopped || remoteInFlight || now - lastRemoteRefresh < REMOTE_VIEW_INTERVAL) return
    if (!fleet.hosts.some((entry) => entry.queueReadable && entry.connection === 'online')) {
      remoteQueues = {}
      return
    }
    remoteInFlight = true
    lastRemoteRefresh = now
    void readRemoteQueues(fleet.hosts).then((snapshot) => {
      if (stopped) return
      remoteQueues = snapshot
      return publish()
    }).catch(log).finally(() => {
      remoteInFlight = false
    })
  }

  async function launch(task) {
    let workspace
    try {
      workspace = (await workspaces()).find((entry) => entry.id === task.workspaceId)
    } catch {
      await queue.recordLaunch(task.id, { rejected: true, detail: 'Could not verify the local workspace.' })
      return
    }
    if (!workspace) {
      await queue.recordLaunch(task.id, { rejected: true, detail: 'The local workspace is unavailable.' })
      return
    }

    pendingEvents = []
    try {
      let result
      try {
        result = await orca.host.call('agent.launch', {
          workspaceId: task.workspaceId,
          agent: task.agent,
          prompt: task.prompt
        })
      } catch (error) {
        const rejected = REJECTED_LAUNCH_CODES.has(error?.code)
        await queue.recordLaunch(task.id, {
          rejected,
          detail: rejected ? `Orca refused the launch (${error.code}).` : 'Launch outcome unknown. Check Orca before releasing the slot.'
        })
        return
      }
      if (!result?.terminalId) {
        await queue.recordLaunch(task.id, { detail: 'Orca returned no terminal identifier. Check the launch.' })
        return
      }
      await queue.recordLaunch(task.id, { terminalId: result.terminalId })
      for (const event of pendingEvents) {
        if (event.terminalId === result.terminalId) await queue.observe(event)
      }
    } finally {
      pendingEvents = null
    }
  }

  async function inventories(tasks) {
    const workspaceIds = new Set(tasks.filter((task) => task.terminalId).map((task) => task.workspaceId))
    const found = new Map()
    await Promise.all([...workspaceIds].map(async (workspaceId) => {
      try {
        const result = await orca.host.call('terminal.list', { workspaceId })
        if (!result.truncated) found.set(workspaceId, new Set(result.terminals.map(({ id }) => id)))
      } catch {
        // A failed inventory does not prove the worker has stopped.
      }
    }))
    return found
  }

  async function pendingTurnStatuses(tasks) {
    const workspaces = new Set(tasks.filter((task) => task.pendingDoneAt).map((task) => task.workspaceId))
    const found = new Map()
    await Promise.all([...workspaces].map(async (workspaceId) => {
      try {
        const { agents } = await orca.host.call('agents.list', { workspaceId })
        found.set(workspaceId, new Map(agents.filter(({ terminalId }) => terminalId).map((agent) => [agent.terminalId, agent])))
      } catch (error) {
        log(error)
      }
    }))
    return found
  }

  function wake(delay = 0) {
    if (stopped) return
    if (busy) {
      wakeRequested = true
      return
    }
    clearTimeout(timer)
    timer = setTimeout(() => void tick(), delay)
    timer.unref?.()
  }

  async function tick() {
    busy = true
    wakeRequested = false
    let revisit = false
    try {
      const snapshot = await queue.snapshot()
      const active = snapshot.tasks.filter((task) => ACTIVE_STATES.has(task.state))
      const waiting = !snapshot.paused && snapshot.tasks.some((task) => task.state === 'queued')
      revisit = waiting || active.some((task) => task.terminalId || task.state === 'launching')
      if (settingsChanged) await refreshSettings()
      if (stopped) return
      host = await sample()
      if (stopped) return
      refreshFleet()
      refreshRemoteQueues()
      if (active.length) {
        let detected = new Map()
        if (performance.now() - lastInventory >= INVENTORY_INTERVAL) {
          lastInventory = performance.now()
          detected = await inventories(active)
        }
        await queue.reconcile(detected, await pendingTurnStatuses(active))
      }

      if (waiting) {
        capacity = capacityPolicy(host, maxConcurrency, performance.now())
        if (!stopped && performance.now() - lastStart >= TICK_INTERVAL) {
          const task = await queue.claim(capacity.limit)
          if (task) {
            lastStart = performance.now()
            await publish()
            await launch(task)
          }
        }
      } else if (!active.length) {
        capacity = { limit: 0, reason: snapshot.paused ? 'Paused' : 'No tasks waiting' }
      }
      await publish()
    } catch (error) {
      log(error)
    } finally {
      busy = false
      if (wakeRequested) wake()
      else wake(revisit || fleet.hosts.some((entry) => entry.queueReadable && entry.connection === 'online')
        ? TICK_INTERVAL : HOST_IDLE_INTERVAL)
    }
  }

  async function update(operation) {
    const result = await operation
    await publish()
    wake()
    return result
  }

  orca.panels.handle('queue.read', async () => {
    host = await sample()
    refreshFleet()
    refreshRemoteQueues()
    return panelJson(await view())
  })
  orca.panels.handle('host.read', async () => {
    host = await sample()
    refreshFleet()
    return panelJson({ host, fleet })
  })
  orca.panels.handle('queue.remoteSnapshot', async () => {
    const { tasks, paused, target } = await view()
    const active = tasks.filter((task) => ACTIVE_STATES.has(task.state) || task.state === 'queued')
    const recent = tasks.filter((task) => !ACTIVE_STATES.has(task.state) && task.state !== 'queued').slice(-5).reverse()
    return panelJson({
      version: 1, paused, target, sampledAt: Date.now(),
      tasks: [...active, ...recent].map(({ id, title, workspaceName, agent, state, progress, needsInput, enqueuedAt, startedAt, finishedAt }) =>
        ({ id, title, workspaceName, agent, state, progress, needsInput, enqueuedAt, startedAt, finishedAt }))
    })
  })
  orca.panels.handle('queue.workspaces', workspaceChoices)
  orca.panels.handle('queue.enqueue', enqueue)
  orca.panels.handle('queue.reportProgress', reportProgress)
  orca.panels.handle('queue.externalTools', setExternalTools)
  orca.panels.handle('queue.pause', async ({ paused }) => Boolean(await update(queue.setPaused(paused === true))))
  orca.panels.handle('queue.resolve', ({ id, state }) => update(queue.resolve(id, state)))
  orca.panels.handle('queue.openAgent', async ({ id, resume }) => {
    const snapshot = await queue.snapshot()
    const task = snapshot.tasks.find((entry) => entry.id === id)
    if (!task) throw new Error('The task is no longer in the queue history.')
    const result = await openTaskAgent(orca.host, task, { resume: resume === true })
    if (result.reopened && await queue.recordReopenedTerminal(task.id, task.sessionId, result.terminalId)) {
      await publish()
    }
    return { kind: result.kind }
  })
  orca.events.on('agent.status.changed', async (event) => {
    if (pendingEvents && event.terminalId) {
      if (pendingEvents.length >= 128) pendingEvents.shift()
      pendingEvents.push(event)
    }
    try {
      if (await queue.observe(event)) {
        await publish()
        wake()
      }
    } catch (error) {
      log(error)
    }
  })
  orca.settings.onDidChange(() => {
    settingsChanged = true
    wake()
  })
  stopWorker = () => {
    stopped = true
    stopBotBoard()
    botDispatch.stop()
    clearTimeout(timer)
    bridge?.close()
  }
  wake()
}

export function deactivate() {
  stopWorker?.()
}
