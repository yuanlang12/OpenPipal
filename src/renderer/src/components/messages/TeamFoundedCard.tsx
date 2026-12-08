/**
 * TeamFoundedCard —— 普通对话里 AI 用 manage_team 建好项目后的那张卡。
 * 项目已经落盘、左栏已经有它；这里给一个「进入项目」的按钮（进它的主对话）。
 * 主人那句话里已经说了要做什么（firstTask）时，按钮是「开始做」：进主对话并把那段话发出去，不用再说一遍。
 * 名字读项目列表的现值（之后改名，卡片跟着变）；列表里没有它（删了）就不给按钮。
 */
import { ArrowRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ChatMessage } from '../../types'
import { useAgentStore } from '../../stores/agentStore'
import { useAppStore } from '../../stores/appStore'
import { useChatStore } from '../../stores/chatStore'
import { TeamAvatar } from '../agent-mark'

interface FoundedTeam { id: string; name: string; firstTask?: string }

function parseFoundedTeam(message: ChatMessage): FoundedTeam | null {
  try {
    const team = JSON.parse(message.toolArgs || '{}').foundedTeam
    return team && typeof team.id === 'string' ? team : null
  } catch {
    return null
  }
}

export function TeamFoundedCard({ message }: { message: ChatMessage }) {
  const { t } = useTranslation()
  const founded = parseFoundedTeam(message)
  const live = useAgentStore(s => s.teams.find(team => team.id === founded?.id))
  if (!founded) return null
  const name = live?.name ?? founded.name

  return (
    <div className="flex justify-start mb-msg animate-fade-in" data-testid="team-founded-card">
      <div className="max-w-msg w-full flex items-center gap-3 rounded-lg px-3 py-2.5 border border-border bg-surface-50">
        <TeamAvatar teamId={founded.id} size={34} />
        <div className="flex-1 min-w-0">
          <div className="text-chat font-medium text-surface-700 truncate">{name}</div>
          <div className="text-chat-meta text-surface-400 mt-0.5">{t('chat.team.founded')}</div>
        </div>
        {live && (
          <button
            onClick={() => void (async () => {
              await useChatStore.getState().openTeamMain(founded.id)
              if (founded.firstTask) await useChatStore.getState().sendMessage(founded.firstTask, useAppStore.getState().currentRole?.name || 'general')
            })()}
            className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 text-chat-meta font-medium text-brand-600 dark:text-brand-400 hover:bg-brand-50 dark:hover:bg-brand-900/30 rounded-md transition-colors"
            data-testid="team-founded-open"
          >
            {t(founded.firstTask ? 'chat.team.startFirstTask' : 'chat.team.openFirstThread')}<ArrowRight className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}
