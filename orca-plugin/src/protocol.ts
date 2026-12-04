export type QueueTask = {
  id: string
  workspaceName: string
  agent: string
  title: string
  state: 'queued' | 'launching' | 'starting' | 'running' | 'review' | 'finished' | 'failed' | 'cancelled'
  detail?: string
  terminalId?: string
  sessionId?: string
  enqueuedAt?: number
  startedAt?: number
  observedAt?: number
  finishedAt?: number
  needsInput?: boolean
  progress?: { completed: number; total: number; remainingMs: number | null }
}

export type AgentDestination = 'terminal' | 'session' | 'session-reopened' | 'unavailable' | 'focus-unavailable'

export type LocalHostSample = {
  model: string | null
  cores: number
  total: number
  cpu: number | null
  memory: number | null
  disk: { available: number; total: number } | null
  sampledAt: number
}

export type OrcaHost = {
  id: string
  kind: 'environment' | 'ssh'
  name: string
  machineName?: string
  platform?: string
  connection: 'online' | 'unknown' | 'unreachable' | 'disconnected'
  stale?: boolean
  resources?: {
    cores: number | null
    total: number
    memory: number | null
    memorySource: 'available' | 'free'
    load: number | null
    sampledAt: number
  } | null
  agents?: { running: number; waiting: number; truncated: boolean } | null
  queue?: 'installed' | 'absent' | 'pending' | 'unknown'
  queueReadable?: boolean
}

export type RemoteQueue = {
  version: 1
  tasks: QueueTask[]
  paused: boolean
  target: number | null
  sampledAt: number
}

export type QueueSnapshot = {
  paused: boolean
  tasks: QueueTask[]
  capacity: { limit: number; reason: string }
  target: number | null
  maxConcurrency: number
  host: LocalHostSample | null
  fleet: { status: 'loading' | 'ready' | 'unavailable'; hosts: OrcaHost[] }
  remoteQueues: Record<string, RemoteQueue | null>
  bridgeStatus: 'disabled' | 'ready' | 'unavailable'
}

export type QueueWorkspace = { id: string; name: string }
export type HostTelemetry = Pick<QueueSnapshot, 'host' | 'fleet'>

declare module 'orca' {
  interface PluginRequests {
    'queue.read': { input: null; output: QueueSnapshot }
    'host.read': { input: null; output: HostTelemetry }
    'queue.workspaces': { input: null; output: QueueWorkspace[] }
    'queue.enqueue': { input: { workspaceId: string; agent: string; prompt: string; requestId?: string }; output: QueueTask }
    'queue.reportProgress': {
      input: { id: string; requestId: string; completed: number; total: number }
      output: { id: string; changed: boolean }
    }
    'queue.remoteSnapshot': { input: null; output: RemoteQueue }
    'queue.externalTools': { input: { enabled: boolean }; output: null }
    'queue.pause': { input: { paused: boolean }; output: boolean | null }
    'queue.resolve': { input: { id: string; state: 'queued' | 'review' }; output: boolean }
    'queue.openAgent': { input: { id: string; resume: boolean }; output: { kind: AgentDestination } }
  }

  interface PluginPanelEvents {
    'queue.changed': QueueSnapshot
    'host.changed': HostTelemetry
  }
}

export type Bot = { id: string; name: string; avatar: string | null; paused: boolean }
export type BotSubagent = { id: string; title: string; state: string }
export type BotRun = {
  botId: string
  chatId: string
  chatTitle: string
  title: string
  state: 'working' | 'waiting'
  startedAt: number | null
  progress: { completed: number; total: number } | null
  backgroundOnly?: boolean
  subagents?: BotSubagent[]
}
export type BotQueue = {
  botId: string
  chatId: string
  title: string
  fence: number | null
  tasks: { id: string; title: string; state: 'waiting' | 'paused' | 'returned'; startFailed: boolean; next: boolean }[]
}
export type BotBoard = { roster: Bot[]; running: BotRun[]; queues: BotQueue[]; incomplete: boolean }
export type DispatchTask = {
  id: string
  machineId: string
  botId: string
  chatId?: string
  title: string
  state: 'queued' | 'preparing' | 'starting' | 'running' | 'review' | 'finished' | 'failed' | 'cancelled'
  detail?: string | null
  enqueuedAt: number
  claimedAt?: number | null
  startedAt?: number | null
  finishedAt?: number | null
}
export type BotDispatch = {
  defaultLimit: number
  limits: Record<string, number>
  tasks: DispatchTask[]
}
export type BotBoardView = {
  machines: { id: string; name: string; count: number | null }[]
  selected: string | null
  board: BotBoard | null
  status: 'loading' | 'ready' | 'unavailable'
  remoteDispatch: BotDispatch | null
  dispatchStatus: 'loading' | 'ready' | 'unavailable'
}

declare module 'orca' {
  interface PluginRequests {
    'bot.read': { input: null; output: BotBoardView }
    'bot.select': { input: { id: string }; output: null }
    'bot.openOrder': { input: null; output: null }
    'bot.move': {
      input: { machineId: string; chatId: string; id: string; direction: 'up' | 'down'; neighborId: string; fence: number; expectedOrder?: string[] }
      output: boolean
    }
    'bot.open': { input: { machineId: string; botId: string; chatId: string }; output: null }
    'bot.dispatch.status': { input: null; output: BotDispatch }
    'bot.dispatch.limit': { input: { machineId: string; value: number }; output: { value: number } }
    'bot.dispatch.cancel': { input: { machineId: string; id: string }; output: boolean }
    'bot.dispatch.move': {
      input: { machineId: string; id: string; neighborId: string; direction: 'up' | 'down' }
      output: boolean
    }
  }
  interface PluginPanelEvents {
    'bot.changed': BotBoardView
    'bot.dispatch.changed': BotDispatch
  }
}
