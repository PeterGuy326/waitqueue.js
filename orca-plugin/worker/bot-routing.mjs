import { createBotClient } from './bot-runtime.mjs'

const DISPATCH_COMMAND = 'waitqueue-bot-dispatch'
const PLUGIN_KEYS = new Set(['local.waitqueue-agents', 'peterguy326.waitqueue-agents'])
const LEGACY_HANDLER = 'bot.authority'

async function invokeRemoteDispatch(client, action, args) {
  const plugins = await client.call('plugins.list')
  const ready = plugins.filter(({ pluginKey, status }) =>
    PLUGIN_KEYS.has(pluginKey) && (status === 'running' || status === 'idle'))
  if (ready.length > 1) throw new Error('这台机器启用了多个 WaitQueue 实例，请保留一个调度器。')
  const plugin = ready[0]
  if (plugin?.commands?.some(({ id }) => id === DISPATCH_COMMAND)) {
    return client.call('plugins.invokeCommand', {
      pluginKey: plugin.pluginKey, commandId: DISPATCH_COMMAND, args: { action, args }
    })
  }
  if (plugin?.isDev && plugin.pluginKey === 'local.waitqueue-agents') {
    const { result } = await client.call('plugins.devRequest', {
      pluginKey: plugin.pluginKey, name: LEGACY_HANDLER, input: { action, args }, timeoutMs: 3_500
    })
    return result
  }
  throw new Error('这台机器的 Bot 调度器暂不可用，请确认 WaitQueue 已启用并更新。')
}

export function routeBotDispatch(orca, dispatch, connect = createBotClient) {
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

  function handleDispatch(input) {
    const { action = 'status', args = {} } = input ?? {}
    if ((input != null && (typeof input !== 'object' || Array.isArray(input))) ||
        !args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('Bot 派发参数必须是对象。')
    }
    return local(action, args)
  }

  async function request(action, { machineId = 'local', ...args } = {}) {
    if (machineId === 'local') return local(action, args)
    const result = await invokeRemoteDispatch(await connect(machineId), action, args)
    if (action !== 'status') return result
    if (!Number.isInteger(result?.defaultLimit) || !Array.isArray(result?.tasks)) {
      throw new Error('这台机器的 Bot 调度器暂不可用。')
    }
    const { defaultLimit, limits, tasks } = result
    return {
      defaultLimit, limits: { [machineId]: limits?.local ?? defaultLimit },
      tasks: tasks.filter((task) => task.machineId === 'local').map((task) => ({ ...task, machineId }))
    }
  }

  orca.commands.register(DISPATCH_COMMAND, handleDispatch)
  orca.panels.handle(LEGACY_HANDLER, handleDispatch)
  const routed = {
    snapshot: (args) => request('status', args ?? {}),
    enqueue: (args) => request('enqueue', args),
    limit: (args) => request('limit', args),
    move: (args) => request('move', args),
    cancel: (args) => request('cancel', args)
  }
  return routed
}
