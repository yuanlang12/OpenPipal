/**
 * 团队任务列表（形状见 shared/team-thread.ts）：总览和左栏都读这一份。
 * 主进程是事实源：任务状态一变发 team:changed，这里整份重拉；不在渲染层自己推状态。
 */
import { create } from 'zustand'
import type { TaskMergeCheck, ThreadGroup, ThreadLive } from '../../../shared/team-thread'

export interface TeamThreadInfo {
  id: string
  title: string
  group: ThreadGroup
  note?: string
  updatedAt: number
  folder?: string
  legacy?: boolean
  live?: ThreadLive
  /** 停在一张要主人同意的卡上：是哪个工具 */
  ask?: string
  /** 改代码的任务：分支，和最近一次试合并的结论 */
  code?: { branch: string; merge?: TaskMergeCheck }
}

const keyOf = (teamId: string, channel?: string | null): string => `${teamId}\n${channel ?? ''}`

interface TeamThreadsState {
  /** key = 团队 id + 频道 */
  threads: Record<string, TeamThreadInfo[]>
  load: (teamId: string, channel?: string | null) => Promise<void>
}

export const useTeamThreadsStore = create<TeamThreadsState>((set) => ({
  threads: {},
  load: async (teamId, channel) => {
    if (!window.api.listTeamThreads) return
    try {
      const list: TeamThreadInfo[] = (await window.api.listTeamThreads(teamId, channel ?? undefined)) ?? []
      set(s => ({ threads: { ...s.threads, [keyOf(teamId, channel)]: list } }))
    } catch { /* 问不到就留着上一份 */ }
  }
}))

const NO_THREADS: TeamThreadInfo[] = []
export function useTeamThreads(teamId: string | null | undefined, channel?: string | null): TeamThreadInfo[] {
  return useTeamThreadsStore(s => (teamId ? s.threads[keyOf(teamId, channel)] : undefined) ?? NO_THREADS)
}

/** 这个团队已经拉过的每个频道都重拉一遍 */
function reloadTeam(teamId: string): void {
  const { threads, load } = useTeamThreadsStore.getState()
  for (const key of Object.keys(threads)) {
    const [id, channel] = key.split('\n')
    if (id === teamId) void load(id, channel || undefined)
  }
}

// 订阅一次，活到渲染进程结束：团队里有变动 → 重拉那个团队；任何对话跑完一轮无头回合 → 全部重拉（那条对话属于哪个团队这里不知道）
if (typeof window !== 'undefined' && window.api) {
  window.api.onTeamChanged?.((teamId: string) => reloadTeam(teamId))
  window.api.onPeerTurn?.(() => {
    const ids = new Set(Object.keys(useTeamThreadsStore.getState().threads).map(key => key.split('\n')[0]))
    ids.forEach(reloadTeam)
  })
}
