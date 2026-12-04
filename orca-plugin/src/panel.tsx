import {
  atom, Badge, Box, Button, Collapsible, IconButton, Image, plugin, Progress, read, RelativeTime, Row,
  Select, Separator, set, Skeleton, Spinner, Stack, Tab, Tabs, Text, Textarea, type PanelContext
} from 'orca'
import type { Bot, BotBoard, BotBoardView, BotDispatch, BotQueue, BotRun, DispatchTask, HostTelemetry } from './protocol'
import { HostMonitor } from './host-monitor'

const state = atom<BotBoardView>({
  machines: [], selected: null, board: null, status: 'loading', remoteDispatch: null, dispatchStatus: 'loading'
})
const busy = atom(false)
const error = atom('')
const dispatch = atom<BotDispatch | null>(null)
const telemetry = atom<HostTelemetry | null>(null)
const targetBot = atom('')
const draft = atom('')

function report(cause: unknown) {
  set(error, cause instanceof Error ? cause.message : String(cause))
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('bot.changed', (view) => set(state, view)))
  ctx.subscriptions.push(plugin.on('bot.dispatch.changed', (view) => set(dispatch, view)))
  ctx.subscriptions.push(plugin.on('host.changed', (view) => set(telemetry, view)))
  void plugin.request('bot.read', null).then((view) => set(state, view)).catch(report)
  void plugin.request('bot.dispatch.status', null).then((view) => set(dispatch, view)).catch(report)
  void plugin.request('host.read', null).then((view) => set(telemetry, view)).catch(report)
}

async function act(operation: () => Promise<unknown>) {
  if (read(busy)) return
  set(busy, true)
  set(error, '')
  try {
    await operation()
  } catch (cause) {
    report(cause)
  } finally {
    set(busy, false)
  }
}

function Avatar({ bot, size = 26 }: { bot: Bot; size?: number }) {
  return (
    <Box width={size} height={size} shrink={false} align="center" justify="center" radius="sm" background="muted">
      {bot.avatar ? <Image src={bot.avatar} alt={bot.name} size="full" fit="cover" rounded />
        : <Text size="xs" weight="medium">{Array.from(bot.name)[0]}</Text>}
    </Box>
  )
}

function openChat(machineId: string, row: { chatId: string; botId: string }) {
  void act(() => plugin.request('bot.open', { machineId, chatId: row.chatId, botId: row.botId }))
}

function RunningRow({ row, bot, machineId, managed = false }: {
  row: BotRun; bot: Bot; machineId: string; managed?: boolean
}) {
  return (
    <Stack gap="xs">
      <Row gap="sm" align="center">
        <Avatar bot={bot} />
        <Box grow direction="column">
          <Text size="sm" weight="medium" truncate>{row.title}</Text>
          <Text size="xs" muted truncate>{bot.name}{row.chatTitle === 'Home' ? '' : ` · ${row.chatTitle}`}{managed ? ' · WaitQueue' : ''}</Text>
        </Box>
        <Box shrink={false} direction="row" gap="xs" align="center">
          <Badge tone={row.state === 'working' ? 'success' : 'warning'}>
            {row.state === 'working' ? '运行中' : '等你确认'}
          </Badge>
          <IconButton icon="open-external" label={`打开会话：${row.chatTitle}`} tooltip="打开会话" size="xs" variant="ghost"
            disabled={read(busy)} onPress={() => openChat(machineId, row)} />
        </Box>
      </Row>
      {row.state === 'working' ? (
        <Row gap="sm" align="center">
          {row.progress ? (
            <Box grow direction="row" gap="xs" align="center">
              <Box grow><Progress label={`${bot.name}任务计划完成量`} labelHidden
                value={100 * row.progress.completed / row.progress.total} /></Box>
              <Box shrink={false}><Text size="xs" muted>{row.progress.completed}/{row.progress.total}</Text></Box>
            </Box>
          ) : (
            <Box grow direction="row" gap="xs" align="center">
              <Spinner label="执行中" labelHidden />
              <Text size="xs" muted>等待进度上报</Text>
            </Box>
          )}
          {row.startedAt ? <Box shrink={false}>
            <Text size="xs" muted>已用 <RelativeTime at={row.startedAt} format="duration" /></Text>
          </Box> : null}
        </Row>
      ) : null}
    </Stack>
  )
}

function WaitingLane({ queue, bot, machineId }: { queue: BotQueue; bot: Bot; machineId: string }) {
  const fence = queue.fence
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Avatar bot={bot} size={20} />
        <Box grow><Text size="xs" truncate>{bot.name}{queue.title === 'Home' ? '' : ` · ${queue.title}`}</Text></Box>
        <IconButton icon="open-external" label={`打开队列会话：${queue.title}`} tooltip="打开会话" size="xs" variant="ghost"
          disabled={read(busy)} onPress={() => openChat(machineId, queue)} />
      </Row>
      {queue.tasks.map((task, index) => {
        const move = (direction: 'up' | 'down', neighborId?: string) => {
          if (neighborId && fence !== null) void act(() => plugin.request('bot.move', {
            machineId, chatId: queue.chatId, id: task.id, direction, neighborId, fence
          }))
        }
        const before = queue.tasks[index - 1]?.id
        const after = queue.tasks[index + 1]?.id
        const disabled = fence === null || read(busy)
        return (
          <Stack key={task.id} gap="xs">
            <Separator />
            <Row gap="sm" align="center">
              <Box width={20} shrink={false} align="center"><Text muted={!task.next} size="xs">{index + 1}</Text></Box>
              <Box grow><Text size="sm" truncate weight={task.next ? 'medium' : 'regular'}>{task.title}</Text></Box>
              {task.next ? <Badge tone="neutral">下一条</Badge> : null}
              {queue.tasks.length > 1 ? <Box shrink={false} direction="row" gap="xs">
                <IconButton icon="collapse" label={`上移：${task.title}`} tooltip="上移" size="xs" variant="ghost"
                  disabled={disabled || !before} onPress={() => move('up', before)} />
                <IconButton icon="expand" label={`下移：${task.title}`} tooltip="下移" size="xs" variant="ghost"
                  disabled={disabled || !after} onPress={() => move('down', after)} />
              </Box> : null}
            </Row>
          </Stack>
        )
      })}
    </Stack>
  )
}

function AttentionLane({ queue, bot, machineId }: { queue: BotQueue; bot: Bot; machineId: string }) {
  const failed = queue.tasks.filter((task) => task.state === 'returned' && task.startFailed).length
  const returned = queue.tasks.filter((task) => task.state === 'returned' && !task.startFailed).length
  const paused = queue.tasks.filter((task) => task.state === 'paused').length
  const detail = [
    failed ? `${failed} 条因启动失败退回` : '',
    returned ? `${returned} 条退回` : '',
    paused ? `${paused} 条暂停` : ''
  ].filter(Boolean).join(' · ')
  return (
    <Row gap="sm" align="center">
      <Avatar bot={bot} size={20} />
      <Box grow direction="column">
        <Text size="xs" truncate>{bot.name}{queue.title === 'Home' ? '' : ` · ${queue.title}`}</Text>
        <Text size="xs" muted>{detail}</Text>
      </Box>
      <IconButton icon="open-external" label={`查看消息：${bot.name} · ${queue.title}`} tooltip="查看原消息"
        size="xs" variant="ghost" disabled={read(busy)} onPress={() => openChat(machineId, queue)} />
    </Row>
  )
}

const dispatchState = {
  queued: '排队中', preparing: '准备派发', starting: '等待 Bot 启动', running: '运行中',
  review: '待核对', finished: '已结束', failed: '未完成', cancelled: '已撤回'
} as const
const finalStates = new Set(['finished', 'failed', 'cancelled'])

function DispatchControls({ machineId, limit, occupied }: { machineId: string; limit: number; occupied: number }) {
  const change = (value: number) => void act(() => plugin.request('bot.dispatch.limit', { machineId, value }))
  return (
    <Row gap="xs" align="center">
      <Badge tone={occupied >= limit ? 'warning' : 'neutral'}>派发占用 {occupied}</Badge>
      <Text size="xs" muted>上限</Text>
      <IconButton icon="remove" label="降低这台机器的派发上限" size="xs" variant="ghost"
        disabled={limit <= 1 || read(busy)} onPress={() => change(limit - 1)} />
      <Box width={20} align="center" shrink={false}><Text size="sm" weight="medium">{limit}</Text></Box>
      <IconButton icon="add" label="提高这台机器的派发上限" size="xs" variant="ghost"
        disabled={limit >= 12 || read(busy)} onPress={() => change(limit + 1)} />
    </Row>
  )
}

function SubmitTask({ machineId, bots }: { machineId: string; bots: Bot[] }) {
  const choices = bots.filter((bot) => !bot.paused)
  if (!choices.length) return null
  const botId = choices.some(({ id }) => id === read(targetBot)) ? read(targetBot) : ''
  const submit = () => {
    if (!botId || !read(draft).trim()) return
    void act(async () => {
      await plugin.request('bot.dispatch.enqueue', { machineId, botId, prompt: read(draft) })
      set(draft, '')
    })
  }
  return (
    <Collapsible title="提交 Bot 任务">
      <Stack gap="sm">
        <Select label="执行 Bot" value={botId} placeholder="选择 Bot"
          options={choices.map(({ id, name }) => ({ value: id, label: name }))}
          disabled={read(busy)} onChange={(value) => set(targetBot, value)} />
        <Textarea label="任务" placeholder="描述你要 Bot 做什么" rows={3} maxLength={4096}
          value={read(draft)} onChange={(value) => set(draft, value)} onSubmit={submit}
          disabled={read(busy)} />
        <Button size="sm" disabled={!botId || !read(draft).trim() || read(busy)} onPress={submit}>加入派发队列</Button>
      </Stack>
    </Collapsible>
  )
}

function DispatchRow({ task, bot, waiting, awaitingInput }: {
  task: DispatchTask
  bot?: Bot
  waiting?: { position: number; before?: string; after?: string; botOccupied: boolean }
  awaitingInput?: boolean
}) {
  const { chatId, machineId, botId, id, title } = task
  const busyNow = read(busy)
  const move = (direction: 'up' | 'down', neighborId?: string) => {
    if (neighborId) void act(() => plugin.request('bot.dispatch.move', { machineId, id, direction, neighborId }))
  }
  return (
    <Row gap="sm" align="center">
      {waiting ? <Box width={20} shrink={false} align="center"><Text muted size="xs">{waiting.position}</Text></Box> : null}
      {bot ? <Avatar bot={bot} size={20} /> : null}
      <Box grow direction="column">
        <Text size="sm" truncate>{title}</Text>
        <Text size="xs" muted truncate>{bot?.name ?? 'Bot'}{task.detail ? ` · ${task.detail}` : ''}</Text>
      </Box>
      {waiting ? (
        <Row gap="xs" align="center">
          {waiting.botOccupied ? <Badge tone="neutral">等 Bot 空闲</Badge> : null}
          <IconButton icon="collapse" label={`上移等待任务：${title}`} tooltip="上移" size="xs" variant="ghost"
            disabled={busyNow || !waiting.before} onPress={() => move('up', waiting.before)} />
          <IconButton icon="expand" label={`下移等待任务：${title}`} tooltip="下移" size="xs" variant="ghost"
            disabled={busyNow || !waiting.after} onPress={() => move('down', waiting.after)} />
          <IconButton icon="close" label="撤回等待任务" tooltip="撤回等待任务" size="xs" variant="ghost"
            disabled={busyNow} onPress={() => void act(() => plugin.request('bot.dispatch.cancel', { machineId, id }))} />
        </Row>
      ) : (
        <Row gap="xs" align="center">
          <Badge tone={awaitingInput || task.state === 'review' || task.state === 'failed' ? 'warning' : task.state === 'running' ? 'success' : 'neutral'}>
            {awaitingInput ? '等你确认' : dispatchState[task.state]}
          </Badge>
          {chatId ? <IconButton icon="open-external" label="打开派发会话" tooltip="打开派发会话"
            size="xs" variant="ghost" disabled={busyNow}
            onPress={() => openChat(machineId, { botId, chatId })} /> : null}
        </Row>
      )}
    </Row>
  )
}

function Board({ board, machineId }: { board: BotBoard | null; machineId: string }) {
  const roster = board?.roster ?? []
  const bots = new Map(roster.map((bot) => [bot.id, bot]))
  const view = read(state)
  const snapshot = machineId === 'local' ? read(dispatch) : view.remoteDispatch
  const limit = snapshot ? snapshot.limits[machineId] ?? snapshot.defaultLimit : null
  const tasks = snapshot?.tasks.filter((task) => task.machineId === machineId) ?? []
  const waiting = tasks.filter((task) => task.state === 'queued')
  const occupied = tasks.filter((task) => task.state !== 'queued' && !finalStates.has(task.state))
  const occupiedBots = new Set(occupied.map(({ botId }) => botId))
  const recent = tasks.filter((task) => finalStates.has(task.state))
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)).slice(0, 3)

  const native = board?.running ?? []
  const byChat = new Map(native.map((row) => [row.chatId, row]))
  const occupiedChats = new Set(occupied.map((task) => task.chatId))
  const completedByChat = new Map(tasks.filter((task) => task.chatId && task.finishedAt)
    .map((task) => [task.chatId, task.finishedAt]))
  const nativeOnly = native.filter((row) => {
    const finishedAt = completedByChat.get(row.chatId)
    return !occupiedChats.has(row.chatId) && !(finishedAt && row.startedAt && row.startedAt <= finishedAt)
  })
  const needsAttention = (task: DispatchTask) =>
    task.state === 'review' || (task.chatId ? byChat.get(task.chatId)?.state === 'waiting' : false)
  const readyRows = occupied.filter((task) => !needsAttention(task)).map((task) => ({
    key: task.id,
    botId: task.botId,
    at: task.startedAt ?? task.claimedAt ?? task.enqueuedAt,
    task,
    run: task.state === 'running' && task.chatId ? byChat.get(task.chatId) : undefined
  }))
  const active: { key: string; botId: string; at: number; task?: DispatchTask; run?: BotRun }[] = [
    ...readyRows,
    ...nativeOnly.filter((run) => run.state === 'working').map((run) => ({
      key: run.chatId, botId: run.botId, at: run.startedAt ?? Infinity, run
    }))
  ]
  active.sort((a, b) => a.at - b.at)
  const heldDispatch = occupied.filter(needsAttention)
  const heldNative = nativeOnly.filter((row) => row.state === 'waiting')

  const queues = board?.queues ?? []
  const pending = queues.map((queue) => ({ ...queue, tasks: queue.tasks.filter((task) => task.state === 'waiting') }))
    .filter(({ tasks }) => tasks.length)
  const held = queues.map((queue) => ({ ...queue, tasks: queue.tasks.filter((task) => task.state !== 'waiting') }))
    .filter(({ tasks }) => tasks.length)
  const totalPending = waiting.length + pending.reduce((count, queue) => count + queue.tasks.length, 0)
  const totalHeld = heldDispatch.length + heldNative.length + held.reduce((count, queue) => count + queue.tasks.length, 0)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="sm" wrap>
        <Text weight="medium">并发队列</Text>
        {limit === null ? null : <DispatchControls machineId={machineId} limit={limit} occupied={occupied.length} />}
      </Row>
      {machineId !== 'local' && view.dispatchStatus === 'unavailable' ? (
        <Text muted size="xs">暂时连不上这台机器的 WaitQueue 调度器</Text>
      ) : null}
      <Text muted size="xs">{active.length} 条进行中{board?.incomplete ? ' · 部分会话暂不可读' : ''}</Text>
      {active.map((entry) => {
        const bot = bots.get(entry.botId)
        if (entry.run && bot) return <RunningRow key={entry.key} row={entry.run} bot={bot} machineId={machineId} managed={Boolean(entry.task)} />
        return entry.task ? <DispatchRow key={entry.key} task={entry.task} bot={bot} /> : null
      })}
      <Separator />
      <Row justify="between">
        <Text weight="medium">等待队列</Text>
        <Badge tone="neutral">{totalPending} 条</Badge>
      </Row>
      {!totalPending && snapshot && board && !board.incomplete ? <Text muted size="xs">当前没有等待派发的任务</Text> : null}
      {waiting.map((task, index) => (
        <DispatchRow key={task.id} task={task} bot={bots.get(task.botId)} waiting={{
          position: index + 1, before: waiting[index - 1]?.id, after: waiting[index + 1]?.id,
          botOccupied: occupiedBots.has(task.botId)
        }} />
      ))}
      {pending.length ? <Text size="xs" muted>Orca 原生会话</Text> : null}
      {pending.map((queue) => {
        const bot = bots.get(queue.botId)
        return bot ? <WaitingLane key={queue.chatId} queue={queue} bot={bot} machineId={machineId} /> : null
      })}
      {snapshot ? <SubmitTask machineId={machineId} bots={roster} /> : null}
      {totalHeld ? (
        <Stack gap="sm">
          <Separator />
          <Row justify="between">
            <Text weight="medium">需要处理</Text>
            <Badge tone="warning">{totalHeld} 条</Badge>
          </Row>
          {heldDispatch.map((task) => <DispatchRow key={task.id} task={task} bot={bots.get(task.botId)} awaitingInput={task.state !== 'review'} />)}
          {heldNative.map((row) => {
            const bot = bots.get(row.botId)
            return bot ? <RunningRow key={row.chatId} row={row} bot={bot} machineId={machineId} /> : null
          })}
          {held.map((queue) => {
            const bot = bots.get(queue.botId)
            return bot ? <AttentionLane key={queue.chatId} queue={queue} bot={bot} machineId={machineId} /> : null
          })}
        </Stack>
      ) : null}
      {recent.length ? (
        <Collapsible title="最近结束" description={`${recent.length} 条`}>
          <Stack gap="sm">
            {recent.map((task) => <DispatchRow key={task.id} task={task} bot={bots.get(task.botId)} />)}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

export default function QueuePanel() {
  const view = read(state)
  return (
    <Stack gap="sm">
      {view.selected ? (
        <Tabs label="切换 Bot 机器" value={view.selected} onChange={(id) => void act(() => plugin.request('bot.select', { id }))}>
          {view.machines.map((machine) => <Tab key={machine.id} value={machine.id} label={machine.name}>
            {machine.id === view.selected ? (
              <Stack gap="sm">
                <HostMonitor machine={machine} telemetry={read(telemetry)} />
                {view.board || view.status === 'unavailable' ? <><Separator /><Board board={view.board} machineId={machine.id} /></> : null}
              </Stack>
            ) : null}
          </Tab>)}
        </Tabs>
      ) : null}
      {view.status === 'loading' ? <Skeleton shape="text" lines={3} label="读取 Bot 状态" /> : null}
      {view.status === 'unavailable' ? <Text tone="warning" size="xs">暂时无法读取此机器的 Bot 状态</Text> : null}
      {read(error) ? <Text tone="danger" size="xs">{read(error)}</Text> : null}
    </Stack>
  )
}
