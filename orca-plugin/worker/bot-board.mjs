import { bundledCli, readCli } from './orca-fleet.mjs'
import { createBotClient, moveBotTask, readBotBoard, readBotMachines } from './bot-runtime.mjs'

const POLL_MS = 25_000
const DISPATCH_POLL_MS = 3_000

export function registerBotBoard(orca, dispatch) {
  let machines = []
  let selected = null
  let board = null
  let status = 'loading'
  let timer
  let running
  let stopped = false
  let lastDiscovery = -Infinity
  let remoteDispatch = null
  let dispatchStatus = 'loading'
  let dispatchTimer
  let dispatchRead = 0

  const view = () => ({ machines, selected, board, status, remoteDispatch, dispatchStatus })
  const publish = () => orca.panels.post('bot.changed', view())

  async function refreshDispatch() {
    clearTimeout(dispatchTimer)
    const read = ++dispatchRead
    const machineId = selected
    if (stopped || !machineId || machineId === 'local') return
    const snapshot = await dispatch.snapshot({ machineId }).catch(() => null)
    if (stopped || read !== dispatchRead) return
    remoteDispatch = snapshot
    dispatchStatus = snapshot ? 'ready' : 'unavailable'
    publish()
    dispatchTimer = setTimeout(() => void refreshDispatch(), DISPATCH_POLL_MS)
    dispatchTimer.unref?.()
  }

  function choose(id) {
    selected = id
    remoteDispatch = null
    dispatchStatus = 'loading'
    void refreshDispatch()
  }

  async function refresh() {
    if (running || stopped) return running
    clearTimeout(timer)
    const next = async () => {
      if (!machines.length || performance.now() - lastDiscovery >= 60_000) {
        machines = await readBotMachines()
        lastDiscovery = performance.now()
        if (!machines.some(({ id }) => id === selected)) {
          choose(machines.find(({ count }) => count > 0)?.id ?? 'local')
        }
      }
      const machine = selected
      const current = await readBotBoard(machine)
      if (selected !== machine || stopped) return
      board = current
      status = 'ready'
      publish()
    }
    running = next().catch(() => {
      if (stopped) return
      board = null
      status = 'unavailable'
      publish()
    }).finally(() => {
      running = null
      if (!stopped) {
        timer = setTimeout(() => void refresh(), POLL_MS)
        timer.unref?.()
      }
    })
    return running
  }

  async function select(id) {
    if (!machines.some((machine) => machine.id === id)) throw new Error('此机器已从 Orca 移除。')
    if (id === selected) return
    choose(id)
    board = null
    status = 'loading'
    publish()
    await running
    void refresh()
  }

  orca.panels.handle('bot.read', () => {
    void refresh()
    return view()
  })
  orca.panels.handle('bot.select', ({ id }) => select(id).then(() => null))
  orca.panels.handle('bot.dispatch.status', () => dispatch.snapshot())
  for (const method of ['limit', 'move', 'cancel']) {
    orca.panels.handle(`bot.dispatch.${method}`, async (args) => {
      const result = await dispatch[method](args)
      if (args.machineId === selected) void refreshDispatch()
      return result
    })
  }
  orca.panels.handle('bot.openOrder', async () => {
    const cli = bundledCli()
    if (!cli) throw new Error('Orca 运行时不可用。')
    const { value } = await readCli(cli, ['plugin', 'list'])
    const plugin = value?.plugins?.find((entry) => entry.status === 'running' &&
      entry.pluginKey.endsWith('.waitqueue-agents') && entry.panels?.some(({ id }) => id === 'order'))
    if (!plugin || !(await readCli(cli, ['plugin', 'open', plugin.pluginKey, '--panel', 'order'])).value) {
      throw new Error('暂时无法打开等待队列排序。')
    }
    return null
  })
  orca.panels.handle('bot.move', async ({ machineId, chatId, id, direction, neighborId, fence, expectedOrder }) => {
    if (selected !== machineId || !board?.queues.some((queue) =>
      queue.chatId === chatId && queue.fence === fence && queue.tasks.some((task) => task.id === id))) {
      throw new Error('切换了机器或队列已变化。')
    }
    await running
    try {
      await moveBotTask(await createBotClient(machineId), { chatId, id, direction, neighborId, fence, expectedOrder })
    } finally {
      await refresh()
    }
    return true
  })
  orca.panels.handle('bot.open', async ({ machineId, chatId, botId }) => {
    const pending = machineId === 'local' ? (await dispatch.snapshot()).tasks : remoteDispatch?.tasks ?? []
    if (selected !== machineId ||
      ![...(board?.running ?? []), ...(board?.queues ?? []), ...pending.filter((row) => row.machineId === machineId)]
        .some((row) => row.botId === botId && row.chatId === chatId)) {
      throw new Error('此 Bot 会话暂不可用。')
    }
    const cli = bundledCli()
    if (!cli) throw new Error('Orca 运行时不可用。')
    const { value } = await readCli(cli, ['bot', 'chats', 'open', chatId, '--bot', botId, '--focus'], machineId)
    if (!value) throw new Error('Orca 无法打开该 Bot 会话。')
    return null
  })
  return () => {
    stopped = true
    clearTimeout(timer)
    clearTimeout(dispatchTimer)
  }
}
