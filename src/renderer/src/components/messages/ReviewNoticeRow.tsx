/**
 * ReviewNoticeRow —— 对话流里「自动审核拦下了一步：…」那枚胶囊。
 *
 * 审核员拦下操作时不打断用户，原因只回给模型——模型转述得含糊（"被安全规则拦截"）用户就不知道
 * 到底拦了什么、为什么。这枚胶囊是系统给的事实，不靠模型转述。与规则 / 记忆胶囊同族，壳在 NoticeCapsule。
 * 没有按钮：想让它做，在对话里说一声即可——审核员判断的依据就是用户说过的话。
 */
import { ShieldAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ChatMessage } from '../../types'
import { NoticeCapsule } from './shared/NoticeCapsule'

export function ReviewNoticeRow({ message }: { message: ChatMessage }) {
  const { t } = useTranslation()
  const reason = typeof message.content === 'string' ? message.content : ''
  return (
    <NoticeCapsule
      subtype="review"
      tone="warn"
      icon={<ShieldAlert className="w-3.5 h-3.5" />}
      title={`${reason}\n${t('chat.message.reviewBlockedHint')}`}
    >
      <span className="truncate">{t('chat.message.reviewBlocked', { reason })}</span>
    </NoticeCapsule>
  )
}
