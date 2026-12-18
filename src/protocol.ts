// Read-only panel <-> worker contract for Orca Milestone plugin.
export type MilestoneStatus = 'done' | 'active' | 'blocked' | 'pending' | 'cancelled' | 'skipped' | 'failed'

export type SubtaskStatus = 'done' | 'active' | 'pending'

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done' | 'idle'

export interface Subtask {
  id: string
  title: string
  status: SubtaskStatus
  /** Epoch ms when this step first became active or done. */
  startedAt?: number
  /** Epoch ms when this step first became done. Absent while it is still running. */
  endedAt?: number
  /** Estimated total tokens attributed to this step while it was active. */
  tokens?: number
}

export interface Milestone {
  id: string
  title: string
  implicitTitle?: boolean
  homeChat?: boolean
  note?: string
  status: MilestoneStatus
  subtasks: Subtask[]
  startedAt?: number
  endedAt?: number
  tokens?: number
}

export type ChildState = 'working' | 'done' | 'failed' | 'waiting' | 'cancelled' | 'unknown' | 'pending'
export interface Branch {
  action?: string
  children?: ChildAgent[]
  childTokens?: number
}
export interface ChildAgent extends Branch {
  key: string
  name: string
  task: string
  implicitTask?: boolean
  state: ChildState
  model?: string
  effort?: string
  startedAt?: number
  endedAt?: number
  tokens?: number
  milestones: Milestone[]
  milestoneId?: string
  durationMs?: number
}
export interface SessionSnapshot extends Branch {
  homeChat?: boolean
  implicitTask?: boolean
  turnNumber?: number
  tokens?: number
  historyUpdates?: Record<number,Branch>
  sessionKey: string
  ordinal: number
  promptTitle?: string | null
  historyKey?: string
  previousCount?: number
  model?: string
  effort?: string
  agentName: string | null
  sessionTitle: string | null
  agentState: AgentState
  taskTitle: string | null
  sourceLabel: string
  milestones: Milestone[]
  unplanned?: boolean
}

export interface WorkspaceSnapshot {
  workspaceId: string | null
  workspaceName: string
  branch: string
  sessions: SessionSnapshot[]
  message?: string
  epoch: string
  seq: number
  updatedAt: number
}

export interface HistoryTurn extends Branch {
  untitled?: boolean
  itemStatuses?: Pick<Milestone, 'title' | 'status'>[]
  model?: string
  effort?: string
  number: number
  title: string
  milestones: Milestone[]
  sourceLabel: string
  tokens?: number
}

export interface SnapshotPart {
  epoch: string
  seq: number
  index: number
  parts: number
  data: string
}

declare module 'orca' {
  interface PluginRequests {
    'milestone.load': { output: WorkspaceSnapshot | SnapshotPart | null }
    'milestone.history': {
      input: { sessionKey: string; historyKey: string; from: number; limit?: number }
      output: HistoryTurn[] | null
    }
    'milestone.pause': { output: boolean }
    'milestone.health': { output: { ready: boolean; api: number } }
  }

  interface PluginPanelEvents {
    'milestone.updated': WorkspaceSnapshot | SnapshotPart
  }
}
