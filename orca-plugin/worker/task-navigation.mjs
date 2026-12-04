async function focus(host, terminalId) {
  const answer = await host.call('terminal.focus', { terminalId })
  return { kind: answer.focused ? 'terminal' : 'focus-unavailable', terminalId }
}

export async function openTaskAgent(host, task, { resume = false } = {}) {
  if (task.terminalId) {
    const inventory = await host.call('terminal.list', { workspaceId: task.workspaceId })
    if (inventory.terminals.some(({ id }) => id === task.terminalId)) return focus(host, task.terminalId)
    if (inventory.truncated && !task.sessionId) return { kind: 'focus-unavailable' }
  }
  if (!task.sessionId) return { kind: 'unavailable' }

  const { agents } = await host.call('agents.list', { workspaceId: task.workspaceId })
  const terminals = new Set(agents
    .filter((agent) => agent.agent === task.agent && agent.sessionId === task.sessionId && agent.terminalId)
    .map((agent) => agent.terminalId))
  if (terminals.size === 1) return focus(host, terminals.values().next().value)
  if (terminals.size > 1) return { kind: 'focus-unavailable' }
  if (task.state !== 'finished') return { kind: 'unavailable' }
  if (!resume) return { kind: 'session' }

  const { terminalId } = await host.call('agent.resume', {
    workspaceId: task.workspaceId, agent: task.agent, sessionId: task.sessionId
  })
  try {
    const result = await focus(host, terminalId)
    return { kind: result.kind === 'terminal' ? 'terminal' : 'session-reopened', terminalId, reopened: true }
  } catch {
    return { kind: 'session-reopened', terminalId, reopened: true }
  }
}
