import { useState } from 'react'
import { ChevronDown, Play, Clock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ChatMessage } from '../../types'
import { Markdown } from '../shared/Markdown'
import { toolLabel } from '../../chat/toolPhrases'
import { processRowBodyCls, processRowChevronCls, processRowCls, processRowLabelCls } from './shared/processRow'

interface CodeExecution {
  language: string
  code: string
  stdout: string
  stderr: string
  exitCode: number
  elapsed: number
  description?: string
}

function tryParseExecution(msg: ChatMessage): CodeExecution | null {
  if (!msg.toolArgs) return null
  try {
    const value = JSON.parse(msg.toolArgs) as Partial<CodeExecution> | null
    if (!value || typeof value !== 'object') return null
    if (typeof value.language !== 'string' || typeof value.code !== 'string') return null
    if (typeof value.exitCode !== 'number' || !Number.isFinite(value.exitCode)) return null
    return {
      language: value.language,
      code: value.code,
      stdout: typeof value.stdout === 'string' ? value.stdout : '',
      stderr: typeof value.stderr === 'string' ? value.stderr : '',
      exitCode: value.exitCode,
      elapsed: typeof value.elapsed === 'number' && Number.isFinite(value.elapsed) ? value.elapsed : 0,
      ...(typeof value.description === 'string' ? { description: value.description } : {}),
    }
  } catch {
    return null
  }
}

const LANG_LABELS: Record<string, string> = {
  python: 'Python',
  javascript: 'Node.js',
  bash: 'Shell'
}

/**
 * 跑了一段代码。台面上一行：「运行代码 — 它自己写的一句说明」；代码原文、输出、用的什么语言、花了多久点开才有
 * （所有者 2026-11-13：过程清单写给不写代码的人看）。没成功的同命令行一个规矩：行尾安静地写「未成功」，不标红、不自动展开。
 */
export function CodeExecutionCard({ message }: { message: ChatMessage }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const exec = tryParseExecution(message)
  if (!exec) return null

  const ok = exec.exitCode === 0
  const langLabel = LANG_LABELS[exec.language] || exec.language
  const elapsed = exec.elapsed < 1000 ? `${exec.elapsed}ms` : `${(exec.elapsed / 1000).toFixed(1)}s`

  return (
    <div className="flex justify-start mb-msg animate-fade-in">
      <div className="group/code max-w-msg w-full" data-testid="code-execution-card">
        <button onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className={processRowCls}>
          <Play className="w-3.5 h-3.5 text-ink-tertiary shrink-0" strokeWidth={1.75} />
          <span className={`${processRowLabelCls} shrink-0`}>{toolLabel('execute_code', t)}</span>
          {exec.description && (
            <span className="text-chat-meta text-ink-tertiary truncate min-w-0">— {exec.description}</span>
          )}
          {!ok && !expanded && (
            <span className="ml-auto shrink-0 text-chat-meta text-ink-tertiary" data-testid="code-failed">{t('chat.bashOutput.failed')}</span>
          )}
          <ChevronDown
            className={`${processRowChevronCls} ${!ok && !expanded ? '' : 'ml-auto'} ${expanded ? 'rotate-180' : ''} opacity-0 group-hover/code:opacity-100 group-has-[:focus-visible]/code:opacity-100`}
          />
        </button>

        {/* 点开：语言和用时、代码、输出 */}
        {expanded && (
          <div className={processRowBodyCls}>
            <div className="flex items-center gap-1.5 text-chat-small text-ink-tertiary">
              <span>{langLabel}</span>
              <span>·</span>
              <Clock className="w-3 h-3" />
              <span>{elapsed}</span>
              <span>·</span>
              <span>{t('chat.codeExecution.codeLines', { count: exec.code.split('\n').length })}</span>
            </div>
            <div className="py-1 max-h-48 overflow-auto prose-light text-chat-meta">
              <Markdown content={`\`\`\`${exec.language}\n${exec.code}\n\`\`\``} />
            </div>
            {(exec.stdout || exec.stderr) && (
              <div className="py-1 max-h-40 overflow-auto">
                {exec.stdout && (
                  <pre className="text-chat-meta font-mono text-ink-secondary whitespace-pre-wrap break-all">{exec.stdout}</pre>
                )}
                {exec.stderr && (
                  <pre className="text-chat-meta font-mono text-danger whitespace-pre-wrap break-all">{exec.stderr}</pre>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
