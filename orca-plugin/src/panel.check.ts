import { defineCheck } from 'orca/testing'

const workspace = {
  id: 'workspace-dev', kind: 'folder', name: 'Local project', path: '/example/project',
  branch: null, hostId: 'local'
}
const results = {
  'workspace.list': { workspaces: [workspace], truncated: false },
  'statusBar.update': { ok: true }
}

export default defineCheck({
  empty: { results },
  paused: {
    results,
    storage: {
      'agent-queue.v1': {
        version: 1, paused: true,
        tasks: [
          {
            id: 'queued-task', workspaceId: workspace.id, workspaceName: workspace.name,
            agent: 'codex', title: 'Review dependency changes', prompt: 'Review dependency changes', state: 'queued',
            enqueuedAt: 1_796_300_000_000
          },
          {
            id: 'next-task', workspaceId: workspace.id, workspaceName: workspace.name,
            agent: 'claude', title: 'Check the release notes', prompt: 'Check the release notes', state: 'queued'
          },
          {
            id: 'completed-task', workspaceId: workspace.id, workspaceName: workspace.name,
            agent: 'codex', title: 'Verify the installation', sessionId: 'previous-session', state: 'finished',
            detail: 'success', finishedAt: 1_796_299_000_000
          }
        ]
      }
    }
  }
})
