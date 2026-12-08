import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, FileText, FileSpreadsheet, Presentation, File, FolderOpen, Eye } from 'lucide-react'
import { Markdown } from '../shared/Markdown'
import { ChatMessage } from '../../types'
import { CopyButton } from './shared/CopyButton'
import { PasteButton } from './shared/PasteButton'
import { fmtSize } from '../../utils/format'
import { openInWorkspace, openOutputFile } from '../../utils/openInWorkspace'
import { processRowBodyCls, processRowChevronCls, processRowCls, processRowLabelCls, processRowPreviewCls } from './shared/processRow'

const FILE_TYPES: Record<string, { icon: typeof FileText; color: string; label: string }> = {
  docx: { icon: FileText, color: 'text-blue-600 dark:text-blue-400', label: 'Word' },
  doc:  { icon: FileText, color: 'text-blue-600 dark:text-blue-400', label: 'Word' },
  xlsx: { icon: FileSpreadsheet, color: 'text-green-600 dark:text-green-400', label: 'Excel' },
  xls:  { icon: FileSpreadsheet, color: 'text-green-600 dark:text-green-400', label: 'Excel' },
  pptx: { icon: Presentation, color: 'text-orange-600 dark:text-orange-400', label: 'PowerPoint' },
  ppt:  { icon: Presentation, color: 'text-orange-600 dark:text-orange-400', label: 'PowerPoint' },
  pdf:  { icon: FileText, color: 'text-red-600 dark:text-red-400', label: 'PDF' },
}

function tryParseArgs(msg: ChatMessage): Record<string, any> | null {
  if (!msg.toolArgs) return null
  try { return JSON.parse(msg.toolArgs) } catch { return null }
}

/** 行尾指过去才出现的小按钮（在访达中显示 / 在工作空间预览） */
const hoverActionCls = (group: string): string =>
  `shrink-0 rounded-md p-1.5 text-ink-tertiary opacity-0 transition hover:bg-surface-100 hover:text-ink-primary focus-visible:opacity-100 ${group}`

/**
 * 生成出来的 Word / Excel / PPT / PDF：过程清单里的一行——点一下打开（能预览的就地预览，别的交给系统默认程序）。
 * 以前是一张大卡加三个文字按钮；这一轮做完后轮尾的「成果」卡才是打开文件的正经入口，过程里留一行就够。
 */
function FileRow({ a }: { a: Record<string, any> }) {
  const { t } = useTranslation()
  const ft = a.fileType || ''
  const info = FILE_TYPES[ft] || { icon: File, color: 'text-surface-500', label: ft.toUpperCase() }
  const Icon = info.icon
  const name = a.fileName || a.filePath?.split('/').pop() || t('shell.workspace.fallback.untitledFile')
  const meta = [info.label, ...(a.fileSize > 0 ? [fmtSize(a.fileSize)] : []), ...(a.docType ? [a.docType] : [])].join(' · ')

  return (
    <div className="flex justify-start mb-msg animate-fade-in">
      <div className="group/doc max-w-msg w-full flex items-center" data-testid="document-file-row">
        <button
          onClick={() => a.filePath && openOutputFile(a.filePath, a.title || name)}
          className={`${processRowCls} min-w-0 flex-1`}
          title={t('chat.outputs.open')}
        >
          <Icon className={`w-3.5 h-3.5 shrink-0 ${info.color}`} strokeWidth={1.75} />
          <span className={processRowLabelCls}>{a.title || name}</span>
          <span className={processRowPreviewCls}>{meta}</span>
        </button>
        {a.filePath && (
          <button
            onClick={() => (window.api as any)?.revealFile?.(a.filePath)}
            className={hoverActionCls('group-hover/doc:opacity-100')}
            title={t('shell.workspace.filePreview.revealInFinder')}
            aria-label={t('shell.workspace.filePreview.revealInFinder')}
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * 生成出来的文字稿：一行标题，下面挂着正文，点标题收起。默认展开——文字稿就是给人读的，
 * 学习笔记这类产出主人要的正是在对话里直接看到（E2E TC-3.1 钉着这条）；过程收起后它跟着过程一起收。
 */
function MarkdownDocRow({ message, appName }: { message: ChatMessage; appName?: string }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(true)
  const lines = message.content.split('\n')
  const separatorIdx = lines.indexOf('---')
  const docContent = separatorIdx >= 0 ? lines.slice(separatorIdx + 1).join('\n').trim() : message.content
  // 工具回的标题行自带一个 📄；行首已经画了图标，这里不再留表情（界面里不拿表情当图标）
  const titleLine = (lines[0] || '').replace(/^📄\s*/, '')
  const args = tryParseArgs(message)
  const filePath = args?.filePath as string | undefined

  return (
    <div className="flex justify-start mb-msg animate-fade-in">
      <div className="group/doc max-w-msg w-full" data-testid="document-text-row">
        <div className="flex items-center">
          <button onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className={`${processRowCls} min-w-0 flex-1`}>
            <FileText className="w-3.5 h-3.5 shrink-0 text-ink-tertiary" strokeWidth={1.75} />
            <span className={processRowLabelCls}>{titleLine}</span>
            <ChevronDown className={`${processRowChevronCls} ml-auto ${expanded ? 'rotate-180' : ''} opacity-0 group-hover/doc:opacity-100 group-has-[:focus-visible]/doc:opacity-100`} />
          </button>
          {filePath && (
            <button
              onClick={() => openInWorkspace(filePath, { title: titleLine })}
              className={hoverActionCls('group-hover/doc:opacity-100')}
              title={t('chat.document.previewDocumentTitle')}
              aria-label={t('chat.document.previewDocumentTitle')}
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {expanded && (
          <div className={processRowBodyCls}>
            <div className="prose-light text-chat-label max-h-[32rem] overflow-y-auto">
              <Markdown content={docContent} />
            </div>
            <div className="flex items-center gap-1 mt-2 pt-2 border-t border-surface-100">
              <CopyButton text={docContent} />
              {appName && <PasteButton text={docContent} appName={appName} />}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function DocumentCard({ message, appName }: { message: ChatMessage; appName?: string }) {
  const args = tryParseArgs(message)
  const ft = args?.fileType
  if (ft && ft !== 'md' && ft !== 'txt' && ft in FILE_TYPES) return <FileRow a={args!} />
  return <MarkdownDocRow message={message} appName={appName} />
}
