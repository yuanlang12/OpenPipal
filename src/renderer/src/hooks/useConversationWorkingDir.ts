import { useEffect, useState } from 'react'
import { useChatStore } from '../stores/chatStore'

/**
 * 这条对话在哪个目录里干活：用户选的那个，没选就是默认的（Pal 自己的 > 设置里选的 > App 自带的）。
 * 和输入框上方那条目录栏同一个来源。云端电脑上干活时文件不在本机（cloud）；团队话题成员各有目录（team）。
 */
export function useConversationWorkingDir(): { dir: string | undefined; cloud: boolean; team: boolean } {
  const chosen = useChatStore(s => s.conversationConfig?.workingDir)
  const cloud = useChatStore(s => s.conversationConfig?.cloudComputer === true)
  const team = useChatStore(s => !!s.activeTeamId)
  const workspaceId = useChatStore(s => s.activeWorkspaceId)
  const [fallback, setFallback] = useState<string>('')
  useEffect(() => {
    let cancelled = false
    setFallback('')
    void window.api.getDefaultWorkingDir?.(workspaceId || undefined)
      ?.then((value: { effective: string } | null) => { if (!cancelled && value?.effective) setFallback(value.effective) })
      ?.catch(() => undefined)
    return () => { cancelled = true }
  }, [workspaceId])
  return { dir: chosen || fallback || undefined, cloud, team }
}
