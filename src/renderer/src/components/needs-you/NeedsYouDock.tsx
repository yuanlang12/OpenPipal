/**
 * 「需要你」的落点：输入框正上方。AI 停下来等人的几种时刻（要你点头 / 选一个 / 填几项）
 * 都在这里、都是同一张卡（NeedsCard）。等你处理的是哪一件由 chat/needsYou.ts 现算，这里不存任何东西。
 *
 * 一次只摆一件，其余的在卡的右上角记个数；处理完一件，下一件接着出现。
 * 输入框一直在下面：不想按卡上的选项答，直接打字发出去也算回答。
 *
 * 问卷（questions_v2）不在这里答：它要整页的地方，在右侧面板里（workspace/tabs/QuestionsTab.tsx）。
 * 这里只在它**不在眼前**时留一行入口——窄窗（面板不自动弹）、用户把面板关了、或者切到了别的标签页——
 * 免得 AI 在等、而人不知道有东西要填。问卷正摆在面板里时这一行不出现。
 */
import { useMemo, useState, type FormEvent } from 'react'
import { ListChecks, MessageCircleQuestion } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chatStore'
import { useAppStore } from '../../stores/appStore'
import { useArtifactStore } from '../../stores/artifactStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { collectNeedsYou, offersSessionAllow, type AskField, type NeedsYouRequest } from '../../chat/needsYou'
import { Button } from '../ui'
import { NeedsCard } from './NeedsCard'
import { PermissionCard } from './PermissionCard'

type PermissionNeed = Extract<NeedsYouRequest, { kind: 'permission' }>
type ChoiceNeed = Extract<NeedsYouRequest, { kind: 'choice' }>
type FormNeed = Extract<NeedsYouRequest, { kind: 'form' }>
type QuestionsNeed = Extract<NeedsYouRequest, { kind: 'questions' }>

/** 正在生成中的那组题：artifactStore 的流式稿（content 是 {title, questions} 的 JSON） */
function useStreamingQuestions(): { title: string; questions: unknown[] } | null {
  const streaming = useArtifactStore(s => s.streamingArtifact)
  return useMemo(() => {
    if (!streaming || streaming.type !== 'questions') return null
    try {
      const parsed = JSON.parse(streaming.content || '{}')
      return { title: typeof parsed?.title === 'string' ? parsed.title : '', questions: Array.isArray(parsed?.questions) ? parsed.questions : [] }
    } catch {
      return { title: '', questions: [] } // 半截 JSON：先当成一道题都还没到
    }
  }, [streaming])
}

/** 这份问卷在面板里的标签页编号：生成中的那份借用流式标签页，定稿后是它自己的编号 */
const questionsTabArtifactId = (need: QuestionsNeed): string =>
  need.streaming ? 'streaming' : need.key.slice('questions:'.length)

/** 问卷此刻是不是正摆在眼前（面板开着，且当前标签页就是它） */
function useQuestionsOnScreen(need: QuestionsNeed | undefined): boolean {
  const target = need ? questionsTabArtifactId(need) : null
  return useWorkspaceStore(s =>
    !!target && s.open && s.tabs.some(tab => tab.id === s.activeTabId && tab.kind === 'artifact' && tab.artifactId === target))
}

export function NeedsYouDock() {
  const { t } = useTranslation()
  const messages = useChatStore(s => s.messages)
  const livePermissions = useChatStore(s => s.inlinePermissionRequests)
  const modalPermission = useChatStore(s => s.pendingPermission)
  const pendingQuestions = useChatStore(s =>
    s.pendingQuestionsV2 && s.pendingQuestionsV2.conversationId === s.activeConversationId ? s.pendingQuestionsV2 : null)
  const streamingQuestions = useStreamingQuestions()
  const sendMessage = useChatStore(s => s.sendMessage)
  const roleName = useAppStore(s => s.currentRole?.name) || 'general'

  const waiting = useMemo(() => collectNeedsYou({
    messages,
    isLivePermission: (requestId) => livePermissions.has(requestId),
    modalPermission,
    pendingQuestions,
    streamingQuestions
  }), [messages, livePermissions, modalPermission, pendingQuestions, streamingQuestions])

  // 问卷正摆在面板里时，这里不再提它（人已经在看了）
  const questionsOnScreen = useQuestionsOnScreen(waiting.find((r): r is QuestionsNeed => r.kind === 'questions'))
  const requests = questionsOnScreen ? waiting.filter(r => r.kind !== 'questions') : waiting
  const current = requests[0]
  if (!current) return null
  const more = requests.length > 1 ? t('chat.needsYou.more', { count: requests.length - 1 }) : undefined

  return (
    // 和输入框同一栏宽（消息列 880 居中、左右 20）；下边不留白，和输入框之间的空隙由输入框自己的上内边距给
    <div className="px-5 pt-2" data-testid="needs-you-dock" aria-live="polite">
      <div className="mx-auto max-w-[880px]">
        {current.kind === 'permission' && <PermissionNeedCard key={current.key} need={current} more={more} />}
        {current.kind === 'choice' && (
          <ChoiceNeedCard key={current.key} need={current} more={more} onAnswer={(answer) => { void sendMessage(answer, roleName) }} />
        )}
        {current.kind === 'form' && (
          <FormNeedCard key={current.key} need={current} more={more} onAnswer={(answer) => { void sendMessage(answer, roleName) }} />
        )}
        {current.kind === 'questions' && <QuestionsNeedCard need={current} more={more} />}
      </div>
    </div>
  )
}

/** 有一份问卷在等：这里只是入口，点开在面板里整页填（窄窗里面板占满整栏）。 */
function QuestionsNeedCard({ need, more }: { need: QuestionsNeed; more?: string }) {
  const { t } = useTranslation()
  const open = (): void => {
    // 用户自己点的，不带 auto：窄窗和「刚关过面板」都照样打开
    useWorkspaceStore.getState().openTab({
      kind: 'artifact',
      title: need.title,
      ...(need.title ? {} : { titleKey: 'chat.questions.defaultTitle' }),
      artifactId: questionsTabArtifactId(need)
    })
  }
  return (
    <NeedsCard
      kind="questions"
      icon={<ListChecks strokeWidth={1.75} />}
      title={need.title || t('chat.questions.defaultTitle')}
      // 题目还在生成、一道都没到时先不报数
      description={need.questions.length > 0 ? t('chat.questions.waiting', { count: need.questions.length }) : t('chat.questions.generating')}
      meta={more}
      actions={<Button variant="primary" data-testid="questions-open" onClick={open}>{t('chat.questions.open')}</Button>}
    />
  )
}

/** 对话里要你点头的一件事（卡本身在 PermissionCard，应用的 Pal 也用它） */
function PermissionNeedCard({ need, more }: { need: PermissionNeed; more?: string }) {
  const respondInline = useChatStore(s => s.respondInlinePermission)
  const respondModal = useChatStore(s => s.respondPermission)
  const { request } = need
  return (
    <PermissionCard
      request={request}
      more={more}
      sessionAllow={need.via === 'inline' && offersSessionAllow(request)}
      onRespond={(approved, forSession) => {
        if (need.via === 'modal') respondModal(request.requestId, approved)
        else respondInline(request.requestId, approved, forSession || undefined)
      }}
    />
  )
}

/** AI 让你选一个：点哪个就按哪个回答；都不合适就在下面输入框里自己说。 */
function ChoiceNeedCard({ need, more, onAnswer }: { need: ChoiceNeed; more?: string; onAnswer: (answer: string) => void }) {
  const { t } = useTranslation()
  return (
    <NeedsCard
      kind="choice"
      icon={<MessageCircleQuestion strokeWidth={1.75} />}
      title={need.question}
      meta={more}
      lead={t('chat.needsYou.typeInstead')}
    >
      <div className="flex flex-wrap gap-2 pb-0.5">
        {need.options.map(option => (
          <button key={option.value} type="button" className="op-choice" data-testid="needs-you-option" onClick={() => onAnswer(option.label)}>
            {option.label}
          </button>
        ))}
      </div>
    </NeedsCard>
  )
}

/** AI 让你填几项：一次填完提交；不想逐项填就「都由你定」。 */
function FormNeedCard({ need, more, onAnswer }: { need: FormNeed; more?: string; onAnswer: (answer: string) => void }) {
  const { t } = useTranslation()
  const [values, setValues] = useState<Record<string, string>>({})
  const valueOf = (field: AskField): string => values[field.label] ?? ''
  const change = (field: AskField, value: string): void => setValues(prev => ({ ...prev, [field.label]: value }))
  const requiredFilled = need.fields.filter(field => field.required).every(field => valueOf(field).trim())

  const submit = (event?: FormEvent): void => {
    event?.preventDefault()
    if (!requiredFilled) return
    onAnswer(need.fields.map(field => `${field.label}: ${valueOf(field) || t('chat.askUser.notFilled')}`).join('\n'))
  }
  // 「都由你定」：不想逐项选（或看不懂这些选项）时的出口——必填的没填也能交。已经填了的照样带上
  const youDecide = (): void => {
    const filled = need.fields.filter(field => valueOf(field).trim()).map(field => `${field.label}: ${valueOf(field)}`)
    onAnswer([...filled, t('chat.askUser.youDecideAnswer')].join('\n'))
  }

  return (
    <form onSubmit={submit}>
      <NeedsCard
        kind="form"
        icon={<MessageCircleQuestion strokeWidth={1.75} />}
        title={need.question}
        meta={more}
        lead={<Button variant="ghost" data-testid="ask-user-you-decide" onClick={youDecide}>{t('chat.askUser.youDecide')}</Button>}
        actions={<Button variant="primary" type="submit" data-testid="ask-user-submit" disabled={!requiredFilled}>{t('chat.askUser.submit')}</Button>}
      >
        <div className="space-y-3 pb-1">
          {need.fields.map((field, index) => {
            const id = `needs-you-field-${index}`
            return (
              <div key={field.label}>
                <label htmlFor={id} className="mb-1 block text-sw-sm font-medium text-ink-secondary">
                  {field.label}{field.required && <span className="ml-0.5 text-danger" aria-hidden>*</span>}
                </label>
                {field.type === 'textarea' ? (
                  <textarea id={id} rows={3} className="op-input resize-y" value={valueOf(field)} placeholder={field.placeholder} onChange={e => change(field, e.target.value)} />
                ) : field.type === 'select' && field.options?.length ? (
                  <select id={id} className="op-input" value={valueOf(field)} onChange={e => change(field, e.target.value)}>
                    <option value="">{field.placeholder || t('chat.askUser.selectPlaceholder')}</option>
                    {field.options.map(option => <option key={option} value={option}>{option}</option>)}
                  </select>
                ) : (
                  // 不认识的类型按单行输入：服务端新增字段类型时表单仍能提交
                  <input id={id} type="text" className="op-input" value={valueOf(field)} placeholder={field.placeholder} onChange={e => change(field, e.target.value)} />
                )}
              </div>
            )
          })}
        </div>
      </NeedsCard>
    </form>
  )
}
