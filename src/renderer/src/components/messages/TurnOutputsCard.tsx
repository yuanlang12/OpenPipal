/**
 * TurnOutputsCard —— 一轮做完后，回复下面的「成果」。
 * 只把成果摆出来（一个网页项目摆入口那一个，名字用网页标题），过程里留下的其余文件收在「其他文件」里。
 * 清单是现算的，不进对话记录：团队话题看这一轮的工具调用写过、现在还在的文件，加上这一轮的时间窗里共享文件夹改过的文件
 * （窗口和取舍见 ChatPanel 和 chat/turnOutputs.ts）；普通对话看这一轮生成 / 导出 / 写下的文件。哪些算成果的规则在 shared/turn-outputs.ts。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { AppWindow, ChevronRight, FileArchive, FileSpreadsheet, FileText, Film, FolderOpen, Globe, Image as ImageIcon, Music, Presentation } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { pickTurnOutputs, withoutAppParts, type BuiltAppPackage, type Deliverable, type DeliverableKind, type OutputFile } from '../../../../shared/turn-outputs'
import { useAppsStore } from '../../stores/appsStore'
import { useChatStore } from '../../stores/chatStore'
import { useAppStore } from '../../stores/appStore'
import { AppIcon } from '../AppIcon'
import { fmtSize } from '../../utils/format'
import { openArtifactPreview, openOutputFile } from '../../utils/openInWorkspace'
import { stripDcSuffix } from '../../utils/format'
import type { OutputPreview } from '../../chat/turnOutputs'

export const KIND_ICON: Record<DeliverableKind, { icon: typeof FileText; tint: string }> = {
  web: { icon: Globe, tint: 'text-brand-600 dark:text-brand-400' },
  slides: { icon: Presentation, tint: 'text-orange-600 dark:text-orange-400' },
  doc: { icon: FileText, tint: 'text-blue-600 dark:text-blue-400' },
  sheet: { icon: FileSpreadsheet, tint: 'text-green-600 dark:text-green-400' },
  pdf: { icon: FileText, tint: 'text-red-600 dark:text-red-400' },
  archive: { icon: FileArchive, tint: 'text-surface-500' },
  video: { icon: Film, tint: 'text-purple-600 dark:text-purple-400' },
  audio: { icon: Music, tint: 'text-purple-600 dark:text-purple-400' },
  image: { icon: ImageIcon, tint: 'text-teal-600 dark:text-teal-400' },
  text: { icon: FileText, tint: 'text-surface-500' },
  app: { icon: AppWindow, tint: 'text-brand-600 dark:text-brand-400' }
}
const SHOWN = 4

/** 预览的种类 → 成果行用哪个图标和说法（和文件成果同一套） */
export const ARTIFACT_KIND: Record<string, DeliverableKind> = {
  html: 'web', markdown: 'doc', document: 'doc', 'design-system': 'doc', svg: 'image', canvas: 'image', code: 'text'
}

export type { OutputPreview } from '../../chat/turnOutputs'

/** 预览的那一行：和文件成果同一个样，点了在工作区里打开 */
export function PreviewRow({ preview, testId = 'turn-output-preview' }: { preview: OutputPreview; testId?: string }) {
  const { t } = useTranslation()
  const kind = ARTIFACT_KIND[preview.type] ?? 'doc'
  const name = stripDcSuffix(preview.title) || t('chat.toolCard.artifactFallback')
  return (
    <OutputRow
      kind={kind}
      name={name}
      meta={`${t(`chat.outputs.kind.${kind}`)} · ${t('chat.outputs.preview')}`}
      onOpen={() => openArtifactPreview(preview.id, name)}
      testId={testId}
    />
  )
}

function openFile(file: OutputFile, title?: string): void {
  if (file.path) openOutputFile(file.path, title)
}

/**
 * 一件成果的那一行：图标、名字、一句说明、「打开」。整行都能点。
 * 轮尾成果卡里的文件、对话里 AI 做出来的预览（ToolCallCard）用的是同一行——成果只有一个样。
 */
export function OutputRow({ kind, name, meta, title, onOpen, onReveal, testId = 'turn-output-deliverable', action, icon, busy = false, problem }: {
  kind: DeliverableKind
  name: string
  meta: string
  /** 悬停提示（完整路径这类） */
  title?: string
  onOpen: () => void
  /** 给了就在行尾多一个「在访达中显示」 */
  onReveal?: () => void
  testId?: string
  /** 行尾那颗按钮上的字，默认「打开」；传 null = 这一行现在点不了（没有按钮） */
  action?: string | null
  /** 替掉按类型画的图标（应用用它自己的） */
  icon?: React.ReactNode
  /** 正在做（装应用）：点不动 */
  busy?: boolean
  /** 出了问题：换掉说明那一行，标成警示色，全文摆出来不截断 */
  problem?: string
}) {
  const { t } = useTranslation()
  const { icon: Icon, tint } = KIND_ICON[kind]
  const label = action === undefined ? t('chat.outputs.open') : action
  return (
    <div className="group/out relative flex items-center gap-3 px-3 py-2.5 hover:bg-surface-100/70 dark:hover:bg-surface-100/40 transition-colors" data-testid={testId} data-kind={kind} aria-busy={busy}>
      {/* 整行都能点：按钮铺满整行，文字和图标盖在上面但不拦点击 */}
      {label !== null && (
        <button onClick={onOpen} disabled={busy} className="absolute inset-0 rounded-[inherit] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500" aria-label={`${label} ${name}`} />
      )}
      {/* 很窄的栏（挂靠态又开着团队目录）里先让出图标和「在访达中显示」，把宽度留给名字 */}
      <div className={`pointer-events-none hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-100 dark:bg-surface-100/60 [@container(min-width:340px)]:flex ${tint}`}>
        {icon ?? <Icon className="h-[18px] w-[18px]" strokeWidth={1.75} />}
      </div>
      <div className="pointer-events-none min-w-0 flex-1">
        <div className="line-clamp-2 break-all text-chat font-medium text-ink-primary" title={title}>{name}</div>
        {problem
          ? <div className="break-words text-chat-meta text-danger" data-testid="turn-output-problem">{problem}</div>
          : <div className="truncate text-chat-meta text-ink-tertiary">{meta}</div>}
      </div>
      {onReveal && (
        <button
          onClick={onReveal}
          className="relative hidden shrink-0 rounded-md p-1.5 text-ink-tertiary opacity-0 transition hover:bg-surface-200/70 hover:text-ink-primary focus-visible:opacity-100 group-hover/out:opacity-100 [@container(min-width:340px)]:block"
          title={t('shell.workspace.filePreview.revealInFinder')}
          aria-label={t('shell.workspace.filePreview.revealInFinder')}
          data-testid="turn-output-reveal"
        >
          <FolderOpen className="h-3.5 w-3.5" />
        </button>
      )}
      {label !== null && (
        <span className={`pointer-events-none shrink-0 rounded-full bg-surface-100 px-3 py-1 text-chat-meta font-medium text-brand-600 transition-colors dark:bg-surface-100/60 dark:text-brand-400 ${busy ? 'opacity-60' : 'group-hover/out:bg-brand-500 group-hover/out:text-white'}`} data-testid="turn-output-action">
          {label}
        </span>
      )}
    </div>
  )
}

/**
 * 这一轮写下的文件里有没有 Pal 做的应用（一个包一条），以及去掉了应用零件之后剩下的文件。
 * 是现问主进程的（只看文件，不运行）：装没装、Pal 改没改过都按此刻算；应用列表一变（刚装了一个）就再问一次。
 */
export function useBuiltApps<T extends { path?: string }>(
  files: T[],
  /** 再到工作目录下找这段时间里改过的应用包：模型用命令行改文件时，对话记录里没有点名的路径 */
  scan?: { root?: string; since: number; until: number }
): { apps: BuiltAppPackage[]; rest: T[] } {
  const [apps, setApps] = useState<BuiltAppPackage[]>([])
  const root = scan?.root
  const since = scan?.since
  const until = scan?.until
  const installed = useAppsStore(s => s.apps)
  // 一轮做完再问一次：前面几轮的卡上摆的也是同一个应用，Pal 这一轮改了它，那几张卡不能还写着「已装好」
  const streaming = useChatStore(s => s.isStreaming)
  const pathsKey = files.map(file => file.path).filter(Boolean).join('\n')
  useEffect(() => {
    // 浏览器插件那一侧没有这个接口（应用只在桌面端）
    const where = root && since !== undefined && until !== undefined ? { root, since, until } : undefined
    const asked = pathsKey || where ? window.api.inspectBuiltApps?.(pathsKey ? pathsKey.split('\n') : [], where) : undefined
    if (!asked) { setApps([]); return }
    let cancelled = false
    asked
      .then((list: BuiltAppPackage[]) => { if (!cancelled) setApps(Array.isArray(list) ? list : []) })
      .catch(() => { if (!cancelled) setApps([]) })
    return () => { cancelled = true }
  }, [pathsKey, installed, streaming, root, since, until])
  const rest = useMemo(() => withoutAppParts(files, apps), [files, apps])
  return { apps, rest }
}

/**
 * Pal 做的应用那一行：和别的成果同一个样，只是按钮跟着它的状态走——没装是「安装」，Pal 改过是「更新」，装着是「打开」。
 * 安装是用户在这里点的，不是 Pal 自己装的；装完钉到左栏并打开。
 */
export function BuiltAppRow({ pkg }: { pkg: BuiltAppPackage }) {
  const { t } = useTranslation()
  const live = useAppsStore(s => s.apps.find(app => app.pluginName === pkg.name && app.entry))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const ready = pkg.state === 'installed' && live?.status === 'ready'
  const act = async (): Promise<void> => {
    if (busy) return
    if (ready && live) { useAppStore.getState().openAppPage(live.id); return }
    setBusy(true)
    setFailure('')
    const result = await window.api.installBuiltApp(pkg.dir)
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
    await useAppsStore.getState().load()
    setBusy(false)
    if (!result.ok) { setFailure(result.error || t('chat.outputs.app.failed')); return }
    if (result.problem) { setFailure(result.problem); return }
    if (result.appIds[0]) useAppStore.getState().openAppPage(result.appIds[0])
  }
  const state = busy ? t('chat.outputs.app.installing')
    : pkg.state === 'new' ? t('chat.outputs.app.stateNew')
      : pkg.state === 'changed' ? t('chat.outputs.app.stateChanged')
        : ready ? t('chat.outputs.app.stateInstalled') : t('chat.outputs.app.stateOffline')
  return (
    <OutputRow
      kind="app"
      name={live?.title || pkg.label}
      meta={[t('chat.outputs.kind.app'), state, ...(pkg.unsandboxed && pkg.state !== 'installed' ? [t('chat.outputs.app.unsandboxed')] : [])].join(' · ')}
      title={pkg.dir}
      icon={live ? <AppIcon app={live} className="!h-[18px] !w-[18px]" /> : undefined}
      onOpen={() => void act()}
      onReveal={() => void window.api.revealFile?.(pkg.dir)}
      action={pkg.problem ? null : ready ? t('chat.outputs.open') : pkg.state === 'new' ? t('chat.outputs.app.install') : pkg.state === 'changed' ? t('chat.outputs.app.update') : t('chat.outputs.app.retry')}
      busy={busy}
      problem={pkg.problem || failure || undefined}
      testId="turn-output-app"
    />
  )
}

export function DeliverableRow({ item }: { item: Deliverable }) {
  const { t } = useTranslation()
  const meta = [
    t(`chat.outputs.kind.${item.kind}`),
    ...(item.parts > 0 ? [t('chat.outputs.parts', { count: item.parts + 1 })] : item.file.size ? [fmtSize(item.file.size)] : [])
  ].join(' · ')
  const path = item.file.path
  return (
    <OutputRow
      kind={item.kind}
      name={item.name}
      meta={meta}
      title={item.file.rel}
      onOpen={() => openFile(item.file, item.name)}
      onReveal={path ? () => void window.api.revealFile?.(path) : undefined}
    />
  )
}

interface TurnOutputsCardProps {
  /** 团队话题：看这个团队的共享文件夹 */
  teamId?: string | null
  /** 这一轮在磁盘上动文件的时间窗（毫秒，余量已含）：见 chat/turnOutputs.ts turnFileWindow */
  since: number
  until: number
  /** 这一轮从对话记录里看得出来的文件（见 chat/turnOutputs.ts）；团队话题拿它的路径去问主进程，只列还在的 */
  fromMessages: OutputFile[]
  /** 这一轮的回复正文：里面用链接指到的文件一定算成果 */
  replyText?: string
  /** 最后一轮的卡是跑完才冒出来的，要把它滚进视野 */
  scrollIntoView?: boolean
  /** 这条对话是团队的一条任务：只列它自己的任务文件夹（共享文件夹下的绝对路径），同时在做的别的任务不混进来 */
  within?: string
  /** 这条对话是项目的主对话：只列共享文件夹里、不在任何任务文件夹里的（主对话自己做的活；任务的成果在任务里） */
  outsideTasks?: boolean
  /** 这一轮 AI 做出来的预览（网页 / 文档 / 图…）：和文件成果摆在同一张卡里，排在前面 */
  previews?: OutputPreview[]
  /** 这条对话的工作目录（普通对话）：到里面找这一轮改过的应用包 */
  workDir?: string
}

const NO_PREVIEWS: OutputPreview[] = []
const NO_FILES: OutputFile[] = []

export function TurnOutputsCard({ teamId, since, until, fromMessages, replyText = '', scrollIntoView = false, within, outsideTasks = false, previews = NO_PREVIEWS, workDir }: TurnOutputsCardProps) {
  const { t } = useTranslation()
  // 团队话题：主进程列出的清单（时间窗里改过的 + 工具调用写过且还在的）；没问到之前 / 没有这个接口时用对话记录里的
  const [scanned, setScanned] = useState<OutputFile[] | null>(null)
  const [showAllDeliverables, setShowAllDeliverables] = useState(false)
  const pathsKey = fromMessages.map(file => file.path).join('\n')
  useEffect(() => {
    setScanned(null)
    if (!teamId || !window.api.listTeamOutputs) return
    let cancelled = false
    window.api.listTeamOutputs(teamId, since, until, pathsKey ? pathsKey.split('\n') : [], within, outsideTasks)
      .then((list: OutputFile[]) => { if (!cancelled) setScanned(list ?? []) })
      .catch(() => { /* 问不到就留着对话记录里的 */ })
    return () => { cancelled = true }
  }, [teamId, since, until, pathsKey, within, outsideTasks])

  // Pal 做的应用先认出来：它的文件是零件，不再各自当成果（界面那个 html 不是一个「网页」）。
  // 主对话在主进程答复之前不拿对话记录里的路径顶上：那里面可能有主人仓库里改的代码、任务文件夹里的东西，哪些该摆只有主进程分得清
  const { apps, rest } = useBuiltApps(scanned ?? (outsideTasks ? NO_FILES : fromMessages), { root: workDir, since, until })
  const { deliverables, others } = useMemo(() => pickTurnOutputs(rest, replyText), [rest, replyText])

  const cardRef = useRef<HTMLDivElement>(null)
  const total = apps.length + previews.length + deliverables.length + others.length
  useEffect(() => { if (scrollIntoView && total > 0) cardRef.current?.scrollIntoView({ block: 'nearest' }) }, [scrollIntoView, total])

  // 普通对话里只改了些代码 / 笔记的轮次不出卡：没有要"打开来看"的东西，多一张卡是噪音。
  // 团队话题照出——成员写的文件对话里没有别的入口。
  if (apps.length === 0 && previews.length === 0 && deliverables.length === 0 && (!teamId || others.length === 0)) return null
  const shown = showAllDeliverables ? deliverables : deliverables.slice(0, Math.max(0, SHOWN - previews.length - apps.length))
  const hasResults = apps.length + previews.length + deliverables.length > 0

  return (
    <div ref={cardRef} className="mb-msg flex justify-start animate-fade-in" data-testid="turn-outputs-card">
      <div className="w-full max-w-msg [container-type:inline-size]">
        {hasResults && (
          <>
            <div className="mb-1.5 flex items-center px-1 text-chat-meta text-ink-tertiary">
              <span className="font-medium">{t('chat.outputs.title')}</span>
              {teamId && (
                <button
                  onClick={() => void window.api.openTeamFile?.(teamId, within ? `shared/${within.split(/[\\/]/).pop()}` : 'shared')}
                  className="ml-auto rounded px-1 hover:text-brand-600 focus-visible:text-brand-600 dark:hover:text-brand-400 transition-colors"
                  data-testid="turn-outputs-open-folder"
                >
                  {t('chat.outputs.openFolder')}
                </button>
              )}
            </div>
            <div className="overflow-hidden rounded-xl border border-border bg-surface-50 divide-y divide-border dark:bg-surface-50/60">
              {apps.map(pkg => <BuiltAppRow key={pkg.dir} pkg={pkg} />)}
              {previews.map(preview => <PreviewRow key={preview.id} preview={preview} />)}
              {shown.map(item => <DeliverableRow key={item.file.path ?? item.file.rel} item={item} />)}
              {deliverables.length > shown.length && !showAllDeliverables && (
                <button onClick={() => setShowAllDeliverables(true)} className="w-full px-3 py-2 text-left text-chat-meta text-ink-tertiary hover:text-brand-600 dark:hover:text-brand-400 transition-colors">
                  {t('chat.outputs.moreDeliverables', { count: deliverables.length - shown.length })}
                </button>
              )}
            </div>
          </>
        )}
        {others.length > 0 && <OtherFiles files={others} label={t(hasResults ? 'chat.outputs.others' : 'chat.outputs.changedFiles', { count: others.length })} className={hasResults ? 'mt-1.5' : ''} />}
      </div>
    </div>
  )
}

/** 成果之外的那些文件：收成一行「其他 N 个文件」，点开是一列（轮尾成果卡和侧边面板「成果」页共用） */
export function OtherFiles({ files, label, className = '' }: { files: OutputFile[]; label: string; className?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={className}>
      <button
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="flex items-center gap-1 rounded px-1 py-0.5 text-chat-meta text-ink-tertiary hover:text-ink-secondary transition-colors"
        data-testid="turn-outputs-others-toggle"
      >
        <span>{label}</span>
        <ChevronRight className={`h-3 w-3 transition-transform duration-200 ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && (
        <div className="mt-1 ml-1.5 border-l border-border pl-2 animate-fade-in" data-testid="turn-outputs-others">
          {files.map(file => (
            <button
              key={file.path ?? file.rel}
              onClick={() => openFile(file)}
              className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-surface-100 transition-colors"
              title={file.rel}
              data-testid="turn-output-other"
            >
              <span className="min-w-0 truncate text-chat-meta text-ink-secondary">{file.path && file.rel === file.path ? file.rel.split(/[\\/]/).pop() : file.rel}</span>
              {file.size !== undefined && <span className="ml-auto shrink-0 text-chat-small text-ink-tertiary">{fmtSize(file.size)}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
