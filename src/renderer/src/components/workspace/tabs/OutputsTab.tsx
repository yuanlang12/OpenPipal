import { useMemo } from 'react'
import { Package } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../../stores/chatStore'
import { useConversationWorkingDir } from '../../../hooks/useConversationWorkingDir'
import { conversationOutputs } from '../../../chat/turnOutputs'
import { pickTurnOutputs } from '../../../../../shared/turn-outputs'
import { BuiltAppRow, DeliverableRow, OtherFiles, PreviewRow, useBuiltApps } from '../../messages/TurnOutputsCard'
import { EmptyState } from '../../ui'

/**
 * 「成果」页：这条对话做出来的东西，一处看全。
 * 和每一轮回复下面的成果卡同一套规则、同一种行（shared/turn-outputs.ts 定哪些算成果），只是把所有轮次合起来；
 * 过程里留下的其余文件收在「其他 N 个文件」里。现算，不进对话记录。
 */
export function OutputsTab() {
  const { t } = useTranslation()
  const messages = useChatStore(s => s.messages)
  const workingDir = useConversationWorkingDir()
  const baseDir = workingDir.cloud || workingDir.team ? undefined : workingDir.dir
  const collected = useMemo(() => conversationOutputs(messages, baseDir), [messages, baseDir])
  // Pal 做的应用：一个包一行，它的文件不再各自算成果（和轮尾成果卡一样）
  // 时间窗 = 这条对话从第一句到最后一条消息（前后各放 2 秒）：同一个工作目录里别的对话做的应用不算进来
  const span = useMemo(() => messages.length
    ? { root: baseDir, since: messages[0].timestamp - 2000, until: messages[messages.length - 1].timestamp + 2000 }
    : undefined, [messages, baseDir])
  const { apps, rest } = useBuiltApps(collected.files, span)
  const previews = collected.previews
  const { deliverables, others } = useMemo(() => pickTurnOutputs(rest, collected.replyText), [rest, collected.replyText])

  if (apps.length + previews.length + deliverables.length + others.length === 0) {
    return (
      <div className="flex-1 overflow-y-auto" data-testid="workspace-outputs">
        <EmptyState icon={<Package strokeWidth={1.5} />} title={t('shell.workspace.outputsTab.empty')} hint={t('shell.workspace.outputsTab.emptyHint')} />
      </div>
    )
  }

  const hasResults = apps.length + previews.length + deliverables.length > 0
  return (
    <div className="flex-1 overflow-y-auto p-4 [container-type:inline-size]" data-testid="workspace-outputs">
      {hasResults && (
        <div className="overflow-hidden rounded-xl border border-border bg-surface-50 divide-y divide-border dark:bg-surface-50/60">
          {apps.map(pkg => <BuiltAppRow key={pkg.dir} pkg={pkg} />)}
          {previews.map(preview => <PreviewRow key={preview.id} preview={preview} />)}
          {deliverables.map(item => <DeliverableRow key={item.file.path ?? item.file.rel} item={item} />)}
        </div>
      )}
      {others.length > 0 && (
        <OtherFiles
          files={others}
          label={t(hasResults ? 'chat.outputs.others' : 'chat.outputs.changedFiles', { count: others.length })}
          className={hasResults ? 'mt-2' : ''}
        />
      )}
    </div>
  )
}
