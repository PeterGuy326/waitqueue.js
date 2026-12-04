import { createBotClient } from './bot-runtime.mjs'

export function routeBotDispatch(orca, dispatch) {
  const operations = {
    status: () => dispatch.snapshot(),
    enqueue: dispatch.enqueue,
    limit: dispatch.limit,
    move: dispatch.move,
    cancel: dispatch.cancel
  }

  function local(action, args) {
    if (!Object.hasOwn(operations, action)) throw new Error('未知的 Bot 派发操作。')
    return operations[action]({ ...args, machineId: 'local' })
  }

  async function request(action, { machineId = 'local', ...args } = {}) {
    if (machineId === 'local') return local(action, args)
    const client = await createBotClient(machineId)
    const { result } = await client.call('plugins.devRequest', {
      pluginKey: 'local.waitqueue-agents', name: 'bot.authority', input: { action, args },
      timeoutMs: 3_500
    })
    if (action !== 'status') return result
    if (!Number.isInteger(result?.defaultLimit) || !Array.isArray(result?.tasks)) {
      throw new Error('这台机器的 Bot 调度器暂不可用。')
    }
    const { defaultLimit, limits, tasks } = result
    return {
      defaultLimit, limits: { [machineId]: limits.local ?? defaultLimit },
      tasks: tasks.filter((task) => task.machineId === 'local').map((task) => ({ ...task, machineId }))
    }
  }

  orca.panels.handle('bot.authority', ({ action, args }) => local(action, args))
  const routed = {
    snapshot: (args) => request('status', args ?? {}),
    enqueue: (args) => request('enqueue', args),
    limit: (args) => request('limit', args),
    move: (args) => request('move', args),
    cancel: (args) => request('cancel', args)
  }
  return routed
}
