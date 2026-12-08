import { useState } from 'react'
import { Terminal, ChevronDown, Copy, Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ChatMessage } from '../../types'
import { commandFailed } from '../../chat/processRender'
import { toolLabel } from '../../chat/toolPhrases'
import { processRowChevronCls, processRowCls, processRowLabelCls } from './shared/processRow'

/**
 * 跑了一条命令。台面上只说"执行命令"——命令原文、终端输出、退出码是给想细究的人看的，点开才有
 * （所有者 2026-11-13："普通用户关心这些信息吗"——以前每条命令都是一块展开的深色终端，下载进度表都铺在对话里）。
 * 没成功的也不自动展开、不标红：中间某条命令失败是常事，AI 会自己换办法，值得主人知道的会写在最后的汇报里；
 * 这里只在行尾安静地写一句「未成功」。showCommand = 已经点开了一组命令在看细节，这时每一行直接写命令本身。
 */
export function BashOutputCard({ message, showCommand = false }: { message: ChatMessage; showCommand?: boolean }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)

  // 从 toolArgs 提取命令
  let command = ''
  try {
    const args = JSON.parse(message.toolArgs || '{}')
    command = args.command || ''
  } catch {
    // Malformed tool arguments should not hide already-captured terminal output.
  }

  const output = message.content || ''
  const failed = commandFailed(message)

  const handleCopy = () => {
    navigator.clipboard.writeText(output)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="flex justify-start mb-msg animate-fade-in">
      <div className="group/bash max-w-msg w-full" data-testid="bash-output-card">
        <button onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className={processRowCls}>
          <Terminal className="w-3.5 h-3.5 text-ink-tertiary shrink-0" strokeWidth={1.75} />
          {showCommand && command
            ? <span className="text-chat-meta font-mono text-surface-600 truncate min-w-0">{command}</span>
            : <span className={processRowLabelCls}>{toolLabel(message.toolName || 'bash', t)}</span>}
          {failed && !expanded && (
            <span className="ml-auto shrink-0 text-chat-meta text-ink-tertiary" data-testid="bash-failed">{t('chat.bashOutput.failed')}</span>
          )}
          <ChevronDown
            className={`${processRowChevronCls} ${failed && !expanded ? '' : 'ml-auto'} ${expanded ? 'rotate-180' : ''} opacity-0 group-hover/bash:opacity-100 group-has-[:focus-visible]/bash:opacity-100`}
          />
        </button>

        {/* 点开：命令原文 + 输出，一块终端 */}
        {expanded && (
          <div className="relative mt-1 ml-3 rounded-lg overflow-hidden bg-surface-800 dark:bg-[#0a0a0a] animate-fade-in">
            <pre className="px-3 py-2.5 text-chat-meta font-mono text-surface-200 whitespace-pre-wrap leading-relaxed max-h-64 overflow-y-auto">
              {command && <span className="text-surface-400">{`$ ${command}\n`}</span>}
              {output || t('chat.bashOutput.noOutput')}
            </pre>
            <button
              onClick={handleCopy}
              title={copied ? t('common.actions.copied') : t('common.actions.copy')}
              aria-label={copied ? t('common.actions.copied') : t('common.actions.copy')}
              className="absolute top-2 right-2 text-surface-500 hover:text-surface-300 transition-colors p-1 rounded"
            >
              {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
