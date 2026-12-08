import { create } from 'zustand'

// ---- Workspace Agent（文件系统驱动）----

export interface WorkspaceSummary {
  id: string
  name: string
  icon: string
  description: string
  category?: string
  createdAt: number
  updatedAt: number
  memoryCount: number
  skillCount: number
  taskCount: number
}

export interface WorkspaceSkill {
  name: string
  description: string
  content: string
}

export interface Workspace {
  meta: {
    id: string
    name: string
    icon: string
    description: string
    sourceConversationId?: string
    createdAt: number
    updatedAt: number
  }
  agentMd: string
  meMd: string
  memories: { name: string; content: string }[]
  skills: WorkspaceSkill[]
  toolsConfig: { workingDir?: string; mcpServers?: string[]; disabledTools?: string[] }
  dir: string
}

// ---- 团队（teams/<id>/，界面上叫「项目」：一个 AI 在主对话里协调、自己把每条任务做完，没有成员和组长）----

export type TeamTier = 'readonly' | 'auto' | 'full'

/** 团队停着：暂停 / 归档（主进程 team-store 的 TeamStatus；没有 = 正常） */
export type TeamStatus = 'paused' | 'archived'
/** 团队为什么停着（顶替输入框的那一条按它摆）：暂停 / 归档，或者在云端电脑上（正在搬也算） */
export type TeamHalt = TeamStatus | 'cloud'
/** 在云端电脑上优先：那时本机这份一律停着，不看 status */
export const teamHaltOf = (team: { status?: TeamStatus; cloud?: unknown } | undefined): TeamHalt | undefined => (team?.cloud ? 'cloud' : team?.status)

export interface TeamSummary {
  id: string
  name: string
  tier: TeamTier
  status?: TeamStatus
  /** 搬到了云端电脑上（主进程算好的）；'moving' = 正在搬。在就停着，界面给"打开 / 搬回本机" */
  cloud?: { url: string; ready: boolean } | 'moving'
  channels: string[]
  createdAt: number
  updatedAt: number
}

interface AgentState {
  workspaces: WorkspaceSummary[]
  teams: TeamSummary[]
  loading: boolean
  creating: boolean
}

interface AgentActions {
  // Workspace
  loadWorkspaces: () => Promise<void>
  createFromConversation: (conversationId: string) => Promise<Workspace>
  deleteWorkspace: (id: string) => Promise<void>
  // Team
  loadTeams: () => Promise<void>
  /** 团队目录变了（主进程 team:changed / 话题跑完兜底）：团队列表与 Pal 列表一起重拉（老团队搬回本机时会带回它名单上的 Pal） */
  refreshTeams: () => Promise<void>
  /** 新建项目：主进程只建团队目录（叫「新项目」、章程空着）；名字和章程在主对话里聊出来 */
  foundTeam: () => Promise<TeamSummary>
  createTeam: (data: { name: string; tier?: TeamTier; charter?: string }) => Promise<TeamSummary>
  deleteTeam: (id: string) => Promise<void>
  /** 暂停 / 归档整个团队；null = 恢复。主进程会把正在跑的一并停下 */
  setTeamStatus: (id: string, status: TeamStatus | null) => Promise<void>
}

export const useAgentStore = create<AgentState & AgentActions>((set, get) => ({
  workspaces: [],
  teams: [],
  loading: false,
  creating: false,

  // ---- Team ----

  loadTeams: async () => {
    try {
      const list = await window.api.listTeams?.() || []
      set({ teams: list })
    } catch (err) {
      console.error('[AgentStore] 团队加载失败:', err)
    }
  },

  refreshTeams: async () => {
    await Promise.all([get().loadTeams(), get().loadWorkspaces()])
  },

  foundTeam: async () => {
    const team = await window.api.foundTeam!()
    set({ teams: await window.api.listTeams?.() || [] })
    return team
  },

  createTeam: async (data) => {
    const team = await window.api.createTeam!(data)
    const list = await window.api.listTeams?.() || []
    set({ teams: list })
    return team
  },

  deleteTeam: async (id) => {
    await window.api.deleteTeam!(id)
    const list = await window.api.listTeams?.() || []
    set({ teams: list })
  },

  setTeamStatus: async (id, status) => {
    await window.api.setTeamStatus!(id, status)
    await get().loadTeams()
  },


  // ---- Workspace ----

  loadWorkspaces: async () => {
    try {
      const list = await window.api.listAgentWorkspaces?.() || []
      set({ workspaces: list })
    } catch (err) {
      console.error('[AgentStore] Workspace 加载失败:', err)
    }
  },

  createFromConversation: async (conversationId: string) => {
    set({ creating: true })
    try {
      const workspace = await window.api.createAgentFromConversation!(conversationId)
      // 刷新列表
      const list = await window.api.listAgentWorkspaces?.() || []
      set({ workspaces: list, creating: false })
      return workspace
    } catch (err) {
      set({ creating: false })
      throw err
    }
  },

  deleteWorkspace: async (id: string) => {
    await window.api.deleteAgentWorkspace!(id)
    const list = await window.api.listAgentWorkspaces?.() || []
    set({ workspaces: list })
  }
}))
