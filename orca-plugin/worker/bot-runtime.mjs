import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { bundledCli, readCli } from './orca-fleet.mjs'

const require = createRequire(import.meta.url)
const READ_TIMEOUT = 5_000
let modules

function runtimeModules(cli) {
  if (modules) return modules
  if (!cli) throw new Error('Orca 运行时不可用。')
  const resources = resolve(dirname(cli), '..')
  const root = ['app.asar.unpacked/out', 'app/out', 'out'].map((path) =>
    resolve(resources, path)).find((path) => existsSync(resolve(path, 'cli/runtime/client.js')))
  if (!root) throw new Error('当前 Orca 版本未提供 Bot 队列客户端。')
  const load = (path) => require(resolve(root, path + '.js'))
  const store = load('shared/remote-runtime/host-store/runtime-environment-store-execution')
  store.useInlineEnvironmentStoreForCli()
  modules = {
    ...load('cli/runtime/client'),
    ...load('cli/runtime/pairing/runtime-remote-pairing'),
    ...load('shared/remote-runtime/requests/remote-runtime-request-socket'),
    ...load('shared/agent-session/lifecycle/operations/structured-agent-session-mutation'),
    capabilities: {
      ...load('shared/agent-session/capabilities/agent-session-runtime-capabilities'),
      ...load('shared/agent-session/capabilities/structured-agent-session-surface-capabilities')
    }
  }
  return modules
}

export async function createBotClient(environment, cli = bundledCli()) {
  const sdk = runtimeModules(cli)
  const local = new sdk.RuntimeClient(undefined, READ_TIMEOUT, null, null, cli)
  const connection = environment === 'local' ? null
    : await sdk.resolveRemoteConnection(local.userDataPath, null, environment)
  if (environment !== 'local' && !connection) throw new Error('此机器的 Orca 连接不可用。')
  const caps = sdk.capabilities
  const capabilities = [
    caps.STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
    caps.CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY,
    caps.STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY,
    caps.PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY,
    caps.AGENT_SESSION_QUEUED_MESSAGES_RUNTIME_CAPABILITY,
    caps.AGENT_SESSION_QUEUED_MESSAGE_REORDER_RUNTIME_CAPABILITY,
    caps.AGENT_SESSION_ACCEPTED_SEND_RUNTIME_CAPABILITY,
    'agent-session.background-task-child-views.v1'
  ].filter(Boolean)
  return {
    async call(method, params) {
      const response = connection
        ? await sdk.sendRemoteRuntimeRequestOnSocket(connection, method, params, READ_TIMEOUT,
          undefined, undefined, undefined, capabilities)
        : await local.call(method, params)
      if (!response.ok) throw new Error(response.error.message)
      return response.result
    },
    fingerprint: sdk.structuredAgentSessionPayloadFingerprint,
    operationId: () => sdk.createStructuredAgentSessionOperationId(randomUUID)
  }
}

export function botAvatarPath(bot) {
  const token = /^upload:([a-f0-9]{16})$/.exec(bot.avatar ?? '')?.[1]
  return token && /^[a-f0-9-]{36}$/i.test(bot.id) ? `assets/bot-avatars/${bot.id}-${token}.png` : null
}

async function byBatch(rows, operation) {
  const results = []
  for (let offset = 0; offset < rows.length; offset += 6) {
    results.push(...await Promise.allSettled(rows.slice(offset, offset + 6).map(operation)))
  }
  return results
}

function firstLine(text) {
  return text?.split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 120) ?? ''
}

function messageTitle(body) {
  if (!Array.isArray(body?.blocks)) return ''
  const text = body.blocks.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n')
  if (!text.startsWith('You are responding in the shared group ')) return firstLine(text)
  const instructions = text.split('\n</quoted_room_history>\n', 2)[1]
  const label = instructions?.match(/\(room message [a-f0-9-]+\):\n([\s\S]*)/i)?.[1]
  return firstLine(label) || '群消息'
}

function turnProgress(page) {
  const turnItemId = page.latestTurn?.itemId
  if (!turnItemId) return null
  for (const { body, turnScope } of page.items.toReversed()) {
    if (turnScope?.turnItemId !== turnItemId || body.kind !== 'tool-call' || body.state !== 'completed') continue
    const tool = body.name.toLowerCase().split(/[.:/]/).at(-1)
    if (tool !== 'update_plan' && tool !== 'todowrite') continue
    let input = body.input
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { return null }
    }
    const steps = tool === 'update_plan' ? input?.plan : input?.todos
    if (!Array.isArray(steps) || !steps.length ||
      !steps.every((step) => ['pending', 'in_progress', 'inProgress', 'completed'].includes(step?.status))) return null
    return { completed: steps.filter(({ status }) => status === 'completed').length, total: steps.length }
  }
  return null
}

async function history(client, sessionId) {
  const result = await client.call('agentSession.history', { sessionId, direction: 'tail', limit: 10 })
  if (!result.ok || !result.page) throw new Error('Bot 会话暂不可读。')
  return result.page
}

export async function prepareBotDispatch(client, botId) {
  const { bots } = await client.call('bots.list')
  const bot = bots.find(({ id }) => id === botId)
  if (!bot || bot.paused) throw new Error('目标 Bot 不可用或已暂停。')
  const { sessionId } = await client.call('bots.session.start', { botId })
  if (!sessionId) throw new Error('Orca 未返回 Bot 会话。')
  const page = await history(client, sessionId)
  if (!Number.isInteger(page.fence) || page.working || page.latestTurn || page.queuedMessages?.length) {
    throw new Error('Orca 未提供空闲的新会话。')
  }
  return { chatId: sessionId, fence: page.fence, operationId: client.operationId() }
}

export async function sendBotDispatch(client, { chatId, fence, operationId, prompt }) {
  const method = 'agentSession.send'
  const body = { kind: 'message', role: 'user', blocks: [{ type: 'text', text: prompt }] }
  return client.call(method, {
    envelope: { sessionId: chatId, clientOperationId: operationId, expectedRuntimeFence: fence,
      payloadFingerprint: client.fingerprint({ method, sessionId: chatId, fields: { body } }) },
    body
  })
}

export async function inspectBotDispatch(client, task) {
  const result = await client.call('agentSession.history', { sessionId: task.chatId, direction: 'tail', limit: 40 })
  if (!result.ok || !result.page) throw new Error('暂时无法核对 Bot 会话。')
  const page = result.page
  const entry = page.submissions.find(({ clientMessageId }) => clientMessageId === task.operationId)
  if (entry?.dispatchState === 'rejected') return { state: 'failed', detail: entry.reason || 'Orca 拒绝了发送。' }
  const providerItemId = entry?.providerItemId || task.providerItemId
  const turnId = entry?.answeredInTurn?.turnItemId
  const matches = (turn, itemId) => Boolean(
    turn.userItemId === `orca:${task.operationId}` ||
    (providerItemId && turn.userItemId === providerItemId) || (turnId && itemId === turnId)
  )
  const latest = page.latestTurn
  const turn = latest && matches(latest.turn, latest.itemId) ? latest.turn
    : page.items.find(({ body, itemId }) => body.kind === 'turn' && matches(body, itemId))?.body
  if (!turn) return providerItemId ? { providerItemId } : null
  const times = { startedAt: turn.startedAt ?? null, finishedAt: turn.completedAt ?? null }
  if (turn.state === 'completed') return { ...times, state: !turn.outcome || turn.outcome === 'success' ? 'finished' : 'failed',
    detail: !turn.outcome ? 'Orca 已记录回合结束，结果未确认。' : null }
  if (turn.state === 'interrupted') return { ...times, state: 'failed', detail: 'Orca 已确认回合中断。' }
  if (turn.state === 'unverifiable') return { ...times, state: 'review', detail: 'Orca 无法确认回合已停止。' }
  if (turn.state === 'running') return { ...times, providerItemId, state: 'running' }
  return { providerItemId }
}

function cards(page) {
  return (page.queuedMessages ?? [])
    .filter((card) => !card.steers)
    .sort((a, b) => a.position - b.position)
    .map((card) => ({
      id: card.messageId, title: messageTitle(card.body) || '附带文件的任务',
      state: card.state === 'returned' ? 'returned' : card.paused || page.queuePause ? 'paused' : 'waiting',
      startFailed: card.returnedRejection?.kind === 'startFailed',
      next: card.messageId === page.nextQueuedMessageId
    }))
}

export async function readBotMachines(cli = bundledCli()) {
  if (!cli) throw new Error('Orca 运行时不可用。')
  const { value } = await readCli(cli, ['environment', 'list'])
  const machines = [{ id: 'local', name: '本机' }, ...(value?.environments ?? []).map(({ id, name }) => ({ id, name }))]
  const rosters = await byBatch(machines, async (machine) => {
    const client = await createBotClient(machine.id, cli)
    const { bots } = await client.call('bots.list')
    return bots.length
  })
  return machines.map((machine, index) => ({
    ...machine, count: rosters[index].status === 'fulfilled' ? rosters[index].value : null
  }))
}

function sessionSubagents(roster) {
  const rows = roster?.children ?? [
    ...(roster?.tasks ?? []), ...(roster?.settledTasks ?? []).map((row) => ({ ...row, membership: 'settled' }))
  ]
  return rows.filter((row) => row.kind === 'agent').map((row) => ({
    id: row.id,
    title: firstLine(row.description) || row.name || row.agentType || '子 Agent',
    state: row.outcome ?? (row.membership === 'settled' ? 'done' : row.state ?? 'working')
  }))
}

export async function readBotBoard(machineId, cli = bundledCli()) {
  const client = await createBotClient(machineId, cli)
  const { bots } = await client.call('bots.list')
  const roster = bots.map((bot) => {
    const avatarPath = botAvatarPath(bot)
    return { id: bot.id, name: bot.name, paused: bot.paused,
      avatar: avatarPath && existsSync(new URL(`../${avatarPath}`, import.meta.url)) ? avatarPath : null }
  })
  const botChats = await byBatch(bots, (bot) => client.call('bots.chats', { botId: bot.id }))
  const sessions = []
  let missing = 0
  for (const [index, result] of botChats.entries()) {
    if (result.status === 'rejected') {
      missing++
      continue
    }
    const bot = bots[index]
    for (const chat of result.value.chats) {
      if (chat.closed) continue
      sessions.push({ botId: bot.id, chat })
    }
  }
  const seen = new Set()
  const unique = sessions.filter(({ chat }) => {
    if (seen.has(chat.id)) return false
    seen.add(chat.id)
    return true
  })
  const pages = await byBatch(unique, ({ chat }) => history(client, chat.id))
  const running = []
  const queues = []
  for (const [index, { botId, chat }] of unique.entries()) {
    const page = pages[index].status === 'fulfilled' ? pages[index].value : null
    if (!page || !Object.hasOwn(page, 'queuedMessages')) missing++
    const needsInput = Boolean(page?.actionablePromptIds?.length)
    const subagents = sessionSubagents(page?.backgroundTasks)
    const hasLiveSubagents = subagents.some(({ state }) =>
      ['working', 'running', 'monitoring', 'waiting', 'blocked'].includes(state))
    if (page?.working || needsInput || hasLiveSubagents) {
      const turn = page.latestTurn?.turn
      const userItemId = turn?.userItemId
      let userMessage = page.items?.find(({ itemId }) => itemId === userItemId)
      if (!userMessage && userItemId) {
        try {
          const { item } = await client.call('agentSession.item', { sessionId: chat.id, itemId: userItemId })
          userMessage = item
        } catch {
          // A chat can remain live even when its bounded journal lookup misses the input.
        }
      }
      running.push({
        botId, chatId: chat.id, chatTitle: chat.title || 'Home',
        title: messageTitle(userMessage?.body) || (chat.title && chat.title !== 'Home' ? chat.title : '主页会话'),
        state: needsInput ? 'waiting' : 'working',
        startedAt: turn?.startedAt ?? null,
        progress: page.working ? turnProgress(page) : null,
        backgroundOnly: !page.working && !needsInput,
        subagents
      })
    }
    const waiting = page ? cards(page) : []
    if (waiting.length) queues.push({
      botId, chatId: chat.id, title: chat.title || 'Home',
      fence: Number.isInteger(page.fence) ? page.fence : null,
      tasks: waiting
    })
  }
  queues.sort((a, b) => Number(b.tasks.some(({ state }) => state === 'waiting')) -
    Number(a.tasks.some(({ state }) => state === 'waiting')))
  return { roster, running, queues, incomplete: missing > 0 }
}

export async function moveBotTask(client, { chatId, id, neighborId, direction, fence, expectedOrder }) {
  if (!Number.isInteger(fence) || !['up', 'down'].includes(direction)) throw new Error('此任务暂时无法调整顺序。')
  const page = await history(client, chatId)
  const waiting = cards(page).filter(({ state }) => state === 'waiting')
  const at = waiting.findIndex((entry) => entry.id === id)
  const destination = waiting.findIndex((entry) => entry.id === neighborId)
  const orderMatches = expectedOrder === undefined
    ? destination === at + (direction === 'up' ? -1 : 1)
    : Array.isArray(expectedOrder) && expectedOrder.length === waiting.length &&
      waiting.every((entry, index) => entry.id === expectedOrder[index])
  if (at < 0 || destination < 0 || at === destination || !orderMatches || page.fence !== fence) {
    throw new Error('队列已变化，请按当前顺序重试。')
  }
  const method = 'agentSession.queuedMessageMove'
  const fields = direction === 'up' ? { messageId: id, beforeMessageId: neighborId }
    : { messageId: id, afterMessageId: neighborId }
  const response = await client.call(method, {
    envelope: {
      sessionId: chatId, clientOperationId: client.operationId(), expectedRuntimeFence: fence,
      payloadFingerprint: client.fingerprint({ method, sessionId: chatId, fields })
    },
    ...fields
  })
  if (!response.ok || !['moved', 'unchanged'].includes(response.value?.status)) {
    throw new Error('Orca 未接受这次调整，队列已刷新。')
  }
}
