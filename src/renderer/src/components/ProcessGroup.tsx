/**
 * ProcessGroup — Codex 风的"过程折叠"组件
 *
 * 一个 turn 的所有过程性消息(thinking / tool / search / code)折叠成单条计时分割线:
 *   - 进行中:"处理中 12 秒"(shimmer)+ 默认展开,实时显示每一步
 *   - 完成后:"处理完成 12 秒" 安静的灰字 + 默认折叠(focus 关时由 defaultExpanded 铺开)
 *   - 用户手动点开/收起后,尊重用户选择(不再自动切换)
 *
 * 版式(对标 Claude 官方):元信息**左对齐**在一行,下面一条贯通的细横线 —— 线是"过程到此为止"
 * 的收口,线下面就是结论/成品。不再把文字夹在两截线中间居中,那种版式会把视线拽到屏幕中央,
 * 而这一行本该是可以被忽略的背景信息。展开后每一步也从同一条左边界起排,全列左对齐。
 *
 * **长任务(2026-11-18,所有者:「AI 越来越擅长做长程任务,给用户看的更不应该是全面的细节」)**:
 * 执行中摆出来的行数不随步数变多 —— 计划(AI 自己列的那几步,做到第几步)+ 最近几步,前面的收成一行
 * 「前面 N 步 · 做了些什么」;做完后点开,先是一句统计,再是全部清单(不限行数,点同一行收回去)。规则在 chat/turnProgress.ts。
 * AI 更新计划的那些调用(update_todos)不算一步,不占行 —— 它们只驱动「计划」那一块。
 */
import { useState, useEffect, useMemo, useRef, memo } from 'react'
import { ChevronRight, FileCode, BookOpen, Brain, Search, Terminal, ListChecks, Check, Circle, CircleDot, History } from 'lucide-react'
import { ChatMessage } from '../types'
import { MessageBubble } from './MessageBubble'
import { BashOutputCard } from './messages/BashOutputCard'
import { buildProcessRenderItems, commandFailed, type ProcessRenderItem } from '../chat/processRender'
import { digestSteps, isPlanUpdate, latestPlan, messagesOfItem, planWindow, splitRecent, type PlanItem, type StepDigest, type TurnPlan } from '../chat/turnProgress'
import { ThinkingStream } from './ThinkingStream'
import { FileDisplayInfo } from '../chat/fileDisplay'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Collapse } from './ui'

// 折叠行按钮与旋转 chevron——ProcessGroup 主行 / FileEditGroup 共用(色档差异由调用方追加类)。
// 文字**贴左**、不留 chevron 的位:展开控件一律排在文字**后面**(与分割线那一行同款),
// 这样收起/展开、有没有 chevron,左边界都不动 —— 前置 chevron 会把整列文字推开一格,
// 隐身时那一格还空着,看上去就是"没对齐"。行本身是 hover 组(group/row)。
//
// **chevron 显隐规范(全站统一,ToolCallCard / SubagentCard / FileResultCard … 同款)**:
//   只有 hover 或**键盘**聚焦时才浮现 —— 台面恒定安静,指过去才长出控件。
//   唯一的例外是整轮过程那一行(本文件最下面)和目标那一行(GoalStrip):**展开着**箭头常显,它就是「收起」的入口
//   (所有者 2026-11-18:点开的地方要同时有收起)。组内的小行(探索 / 命令 / 思考…)展开后就几行,不需要。
//   焦点判定用 :focus-visible 而不是 :focus-within —— Chromium 里鼠标点按钮同样给焦点,
//   focus-within 会把"刚点过的那一行"的箭头钉住不走,于是同一个控件因为点没点过而长得
//   不一样,正是用户说的「交互规范不一致」(2026-08-18 实锤)。
// 外形和工具行同一套（messages/shared/processRow.ts）：左边一条细竖线、同样的缩进和字号——
// 聚合行以前没有竖线、字小一号、图标比工具行靠左一截，同一张清单里对不齐（2026-11-13 截图）。
const toggleRowCls = 'group/row w-full flex items-center gap-2 pl-3 pr-2 py-1.5 border-l border-border rounded-r text-left text-chat-label transition-colors'
const toggleButtonCls = `${toggleRowCls} hover:bg-surface-50 dark:hover:bg-surface-100/50`

// 组内展开体的嵌套竖轨——内容缩进一格 + 左侧细竖线挂在标题行下面(对标官方过程栏)。
// 竖线不是装饰:它把"这几行属于上面那一步"这件事画出来,否则展开后多组内容会糊成一片。
const nestedBodyCls = 'mt-1 ml-3 pl-3 border-l border-border space-y-1'

export function formatProcessDuration(ms: number, locale: string, t: TFunction): string {
  const totalSeconds = Math.round(Math.max(0, ms) / 1000)
  const formatter = new Intl.NumberFormat(locale)
  if (totalSeconds < 60) {
    return t('chat.process.duration.seconds', { value: formatter.format(totalSeconds) })
  }
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0
    ? t('chat.process.duration.minutesSeconds', {
        minutes: formatter.format(minutes),
        seconds: formatter.format(seconds),
      })
    : t('chat.process.duration.minutes', { value: formatter.format(minutes) })
}

function ToggleChevron({ open, className = '' }: { open: boolean; className?: string }) {
  return <ChevronRight className={`w-3 h-3 shrink-0 transition duration-200 ${open ? 'rotate-90' : ''} ${className}`} />
}

/** 连续同文件 edit/write 的聚合行：文件芯片 ×N，点开逐次查看（对标官方文件芯片聚合） */
function FileEditGroup({ path, items, roleIcon }: { path: string; items: ChatMessage[]; roleIcon?: string }) {
  const [open, setOpen] = useState(false)
  const base = path.split('/').pop() || path
  return (
    <div data-testid="file-edit-group">
      <button onClick={() => setOpen(v => !v)} className={`${toggleButtonCls} text-ink-secondary hover:text-ink-primary`}>
        <FileCode className="w-3 h-3 shrink-0" />
        <span className="font-medium min-w-0 truncate">{base}</span>
        <span className="text-ink-tertiary shrink-0">×{items.length}</span>
        <ToggleChevron open={open} className="opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
      </button>
      {open && (
        <div className={nestedBodyCls}>
          {items.map(m => <MessageBubble key={m.id} message={m} roleIcon={roleIcon} inProcess />)}
        </div>
      )}
    </div>
  )
}

/** 同一份长期档案的多次查阅聚合成一行——老师关心"它翻了我的教学风格"，不是翻了哪几个文件名 */
function ArchiveReadGroup({
  info,
  items,
  roleIcon
}: {
  info: FileDisplayInfo
  items: ChatMessage[]
  roleIcon?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const isSystem = info.scope === 'role-system'
  return (
    <div data-testid="archive-read-group">
      <button onClick={() => setOpen(v => !v)} className={`${toggleButtonCls} text-emerald-700 dark:text-emerald-300 hover:text-emerald-800 dark:hover:text-emerald-200`}>
        <BookOpen className="w-3 h-3 shrink-0" />
        <span className="font-medium min-w-0 truncate">
          {isSystem
            ? t('chat.process.teachingStyle', { groupName: info.groupName })
            : t('chat.process.memory')}
        </span>
        <span className="text-ink-tertiary shrink-0">{t('chat.process.archiveCount', { count: items.length })}</span>
        <ToggleChevron open={open} className="opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
      </button>
      {open && (
        <div className={nestedBodyCls}>
          {items.map(m => <MessageBubble key={m.id} message={m} roleIcon={roleIcon} inProcess />)}
        </div>
      )}
    </div>
  )
}

/** 相邻探索步骤(翻文件/找文件/搜网页)的聚合行:「探索 · 1 搜索, 2 文件」,点开看逐条 */
function ExploreGroup({
  files,
  searches,
  items,
  roleIcon
}: {
  files: number
  searches: number
  items: ChatMessage[]
  roleIcon?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const parts: string[] = []
  if (searches > 0) parts.push(t('chat.process.exploreSearches', { count: searches }))
  if (files > 0) parts.push(t('chat.process.exploreFiles', { count: files }))
  return (
    <div data-testid="process-explore-group">
      <button onClick={() => setOpen(v => !v)} className={`${toggleButtonCls} text-ink-secondary hover:text-ink-primary`}>
        <Search className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
        <span className="font-medium">{t('chat.process.explore')}</span>
        <span className="text-ink-tertiary min-w-0 truncate">· {parts.join(', ')}</span>
        <ToggleChevron open={open} className="opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
      </button>
      {open && (
        <div className={`${nestedBodyCls} animate-fade-in`}>
          {items.map(m => <MessageBubble key={m.id} message={m} roleIcon={roleIcon} inProcess />)}
        </div>
      )}
    </div>
  )
}

/** 相邻的几条命令并成一行:「执行命令 · 3 条」,有没成功的顺带说一句;点开看每一条跑了什么 */
function CommandGroup({ items }: { items: ChatMessage[] }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const failed = items.filter(commandFailed).length
  return (
    <div data-testid="process-command-group">
      <button onClick={() => setOpen(v => !v)} className={`${toggleButtonCls} text-ink-secondary hover:text-ink-primary`}>
        <Terminal className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
        <span className="font-medium">{t('chat.process.commands')}</span>
        <span className="text-ink-tertiary min-w-0 truncate">
          · {t('chat.process.commandCount', { count: items.length })}{failed > 0 ? `，${t('chat.process.commandFailedCount', { count: failed })}` : ''}
        </span>
        <ToggleChevron open={open} className="opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
      </button>
      {open && (
        <div className={`${nestedBodyCls} animate-fade-in`}>
          {/* 点开了就是要看细节：这里每一行写出命令本身 */}
          {items.map(m => <BashOutputCard key={m.id} message={m} showCommand />)}
        </div>
      )}
    </div>
  )
}

/**
 * 连续 thinking 段的聚合折叠行:默认一行,点开看全文——思考内容量大,不再默认平铺。
 * 行文案讲的是**状态**不是数量:还在想 → 「思考中」(扫光);想完了 → 「已思考 12 秒」。
 * 「· N 段」是实现细节(模型分几次吐 reasoning),对读的人零价值,已去掉。
 */
function ThinkGroup({ items, isActive }: { items: ChatMessage[]; isActive: boolean }) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  // 还在想 = 本轮仍在跑 且 最后一段还没落下 thinkingMs(它由 thinking_end 写)。
  // 历史会话没有这个字段,但它们的 turn 早就不 active 了,不会被误判成"思考中"。
  const live = isActive && items[items.length - 1]?.thinkingMs === undefined
  const thoughtMs = items.reduce((sum, m) => sum + (m.thinkingMs ?? 0), 0)
  // 门槛是 1 秒不是 0:400ms 四舍五入成 0,会写出「已思考 0 秒」——
  // 而它正上方的分割线在同样情况下是特意不写秒数的("看着像消息丢了"),同屏自相矛盾。
  const label = live
    ? t('chat.message.thinking')
    : thoughtMs >= 1000
      ? t('chat.process.thoughtDuration', {
          duration: formatProcessDuration(thoughtMs, i18n.resolvedLanguage || i18n.language, t)
        })
      : t('chat.process.thought')  // 旧数据没有耗时:退回中性说法,不编一个秒数
  // 有些模型(deepseek-v4-flash 实测)只发 thinking 的起止事件、不吐 reasoning 正文,
  // 于是这一组有耗时却没有内容。此时**不给它展开控件**:hover 出一个箭头、点开却是空的,
  // 比没有箭头更糟。行照旧显示"已思考 N 秒"——耗时本身仍是有效信息。
  const hasText = items.some(m => (m.thinkingContent || '').trim().length > 0)
  const head = (
    <>
      <Brain className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
      <span className={`font-medium ${live ? 'sw-loading-shimmer' : ''}`}>{label}</span>
    </>
  )
  if (!hasText) {
    return (
      <div data-testid="process-think-group">
        <div className={`${toggleRowCls} text-ink-secondary`}>{head}</div>
      </div>
    )
  }
  return (
    <div data-testid="process-think-group">
      <button onClick={() => setOpen(v => !v)} className={`${toggleButtonCls} text-ink-secondary hover:text-ink-primary`}>
        {head}
        <ToggleChevron open={open} className="opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
      </button>
      {open && (
        <div className={`${nestedBodyCls} animate-fade-in`}>
          {items.map(m => (
            <ThinkingStream key={m.id} content={m.thinkingContent} />
          ))}
        </div>
      )}
    </div>
  )
}

/** 执行中摆最近几行。做完后点开是全部,不限行数(所有者 2026-11-18:不想看再收起就行,收起后只剩用时那一行) */
const RECENT_ROWS = 4

/** 一截过程「做了些什么」的一句话:查看文件 7 次 · 执行命令 3 条(1 条没成功)· 写改 4 个文件 */
function digestText(digest: StepDigest, t: TFunction): string {
  const parts: string[] = []
  if (digest.lookups > 0) parts.push(t('chat.process.digest.lookups', { count: digest.lookups }))
  if (digest.searches > 0) parts.push(t('chat.process.digest.searches', { count: digest.searches }))
  if (digest.commands > 0) {
    parts.push(t('chat.process.digest.commands', { count: digest.commands })
      + (digest.commandsFailed > 0 ? t('chat.process.digest.commandsFailed', { count: digest.commandsFailed }) : ''))
  }
  if (digest.filesChanged > 0) parts.push(t('chat.process.digest.filesChanged', { count: digest.filesChanged }))
  if (digest.handoffs > 0) parts.push(t('chat.process.digest.handoffs', { count: digest.handoffs }))
  return parts.join(' · ')
}

/**
 * 计划里的那几项：打勾的、正在做的、没做的。live = 这一轮还在跑，正在做的那一项带扫光。
 * 过程里的计划块和输入框上方的计划条（PlanStrip）用的是同一份。
 */
export function PlanItems({ items, live, doneHidden = 0, restHidden = 0 }: { items: PlanItem[]; live: boolean; doneHidden?: number; restHidden?: number }) {
  const { t } = useTranslation()
  return (
    <>
      {doneHidden > 0 && (
        <div className="text-chat-meta text-ink-tertiary" data-testid="process-plan-done-hidden">{t('chat.process.plan.doneHidden', { count: doneHidden })}</div>
      )}
      {items.map((item, index) => (
        <div key={`${index}:${item.content}`} className="flex items-start gap-2 text-chat-label" data-testid="process-plan-item" data-status={item.status}>
          {item.status === 'completed'
            ? <Check className="mt-[3px] w-3.5 h-3.5 shrink-0 text-success" strokeWidth={1.75} />
            : item.status === 'in_progress'
              ? <CircleDot className="mt-[3px] w-3.5 h-3.5 shrink-0 text-ink-primary" strokeWidth={1.75} />
              : <Circle className="mt-[3px] w-3.5 h-3.5 shrink-0 text-ink-tertiary" strokeWidth={1.75} />}
          <span className={
            item.status === 'completed' ? 'text-ink-secondary'
              : item.status === 'in_progress' ? `font-medium text-ink-primary ${live ? 'sw-loading-shimmer' : ''}`
                : 'text-ink-tertiary'
          }>{item.content}</span>
        </div>
      ))}
      {restHidden > 0 && (
        <div className="text-chat-meta text-ink-tertiary" data-testid="process-plan-rest-hidden">{t('chat.process.plan.restHidden', { count: restHidden })}</div>
      )}
    </>
  )
}

/**
 * 计划块（这一轮做完以后）：执行中计划钉在输入框上方（PlanStrip），不在过程里；做完回到这一轮的过程里——
 * 全部完成的，点开过程能在统计下面翻到；没做完（被停了、出错了）的留在台面上，让人看得到停在哪一步。
 * 计划太长时只摆停下的那一步前后几项(planWindow)。
 */
function PlanBlock({ plan }: { plan: TurnPlan }) {
  const { t } = useTranslation()
  const { doneHidden, shown, restHidden } = planWindow(plan)
  return (
    <div data-testid="process-plan" data-done={plan.done} data-total={plan.total}>
      <div className={`${toggleRowCls} text-ink-secondary`}>
        <ListChecks className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
        <span className="font-medium">{t('chat.process.plan.title')}</span>
        <span className="text-ink-tertiary tabular-nums">· {plan.done}/{plan.total}</span>
      </div>
      <div className="ml-3 pl-3 border-l border-border py-0.5 space-y-1">
        <PlanItems items={shown} live={false} doneHidden={doneHidden} restHidden={restHidden} />
      </div>
    </div>
  )
}

/** 执行中收起来的前面那一截:「前面 19 步 · 查看文件 7 次 · 执行命令 3 条」,点开才逐行看 */
function EarlierGroup({ items, renderItem }: { items: ProcessRenderItem[]; renderItem: (item: ProcessRenderItem) => React.ReactNode }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const digest = digestSteps(items.flatMap(messagesOfItem))
  const summary = digestText(digest, t)
  return (
    <div data-testid="process-earlier" data-steps={digest.steps}>
      <button onClick={() => setOpen(v => !v)} aria-expanded={open} className={`${toggleButtonCls} text-ink-secondary hover:text-ink-primary`}>
        <History className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
        <span className="font-medium shrink-0">
          {digest.steps > 0 ? t('chat.process.earlierSteps', { count: digest.steps }) : t('chat.process.earlier')}
        </span>
        {summary && <span className="text-ink-tertiary min-w-0 truncate">· {summary}</span>}
        <ToggleChevron open={open} className="opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
      </button>
      {open && <div className={`${nestedBodyCls} animate-fade-in`}>{items.map(renderItem)}</div>}
    </div>
  )
}

interface ProcessGroupProps {
  messages: ChatMessage[]
  /** 本 turn 是否正在执行(streaming + 最后一个 turn) */
  isActive: boolean
  roleIcon?: string
  /** 整轮起点 — **agent 真正开跑的时刻**(ConversationTurn.agentStartTs,回落用户消息时间戳)。
   *  不用用户按下回车的时刻:那之间可能夹着一段没有任何产出的等待(供应商 429 后换端点重试、
   *  排队),把它计进"处理"会写出 23 秒而展开只有一步 2 秒的思考。 */
  turnStartTs?: number
  /** 整轮终点(最终回答落地时间戳)— 用于算真实耗时 */
  turnEndTs?: number
  /** 完成后的默认展开态:focus 关时已完成 turn 直接铺开台面,不再折叠 */
  defaultExpanded?: boolean
  /** 本轮还在等模型服务开口(按下回车了,但一个模型事件都没到)。
   *  为真时明确写「等待模型响应 N 秒」：把连接/排队/首字节延迟与生成阶段分开，
   *  同时让计时从 0 连续可见，避免首个事件到达时数字凭空跳到数秒。 */
  awaitingModel?: boolean
  /** 这一轮正卡在「等你点头」上（输入框上方挂着一张要你确认的卡）。状态行如实写「等你确认」，
   *  不扫光、不报秒数：这段时间没有任何事在发生，写「处理中 40 秒」是在说假话。 */
  awaitingUser?: boolean
  /** 运行没有正常收尾。产品恢复提示仍留在台面，但不能把分割线写成「处理完成」。 */
  interrupted?: boolean
}

function ProcessGroupComponent({ messages, isActive, roleIcon, turnStartTs, turnEndTs, defaultExpanded = false, awaitingModel = false, awaitingUser = false, interrupted = false }: ProcessGroupProps) {
  const { t, i18n } = useTranslation()
  // 进行中默认展开;完成后按 defaultExpanded(focus 关 → 铺开)
  const [expanded, setExpanded] = useState(isActive || defaultExpanded)
  const userToggled = useRef(false)

  // isActive 变化时(执行完成 active:true→false),若用户没手动操作过则回落到默认态。
  // defaultExpanded 变化 = 用户拨了全局 focus 开关 —— 那是一条显式命令,清掉本轮的手动状态。
  // 不清的话,凡是被手动展开/收起过的轮次会对开关永久免疫,开关看上去"对有些轮次不生效"。
  const prevDefaultExpanded = useRef(defaultExpanded)
  useEffect(() => {
    if (prevDefaultExpanded.current !== defaultExpanded) {
      prevDefaultExpanded.current = defaultExpanded
      userToggled.current = false
    }
    if (!userToggled.current) setExpanded(isActive || defaultExpanded)
  }, [isActive, defaultExpanded])

  // 进行中:秒数实时走(每秒一个 tick,只影响这一条分割线)
  const [nowTs, setNowTs] = useState(() => Date.now())
  useEffect(() => {
    if (!isActive) return
    const timer = setInterval(() => setNowTs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [isActive])

  // 计划(AI 自己列的那几步)和一步步的动作分开算:更新计划的调用不占行,只驱动「计划」那一块
  const plan = useMemo(() => latestPlan(messages), [messages])
  const items = useMemo(() => buildProcessRenderItems(messages.filter(m => !isPlanUpdate(m))), [messages])
  // 执行中只摆最近几行,前面的收成一行;做完后(点开时)全摆
  const { earlier, recent: rows } = isActive ? splitRecent(items, RECENT_ROWS) : { earlier: [], recent: items }
  const digest = useMemo(() => digestSteps(messages), [messages])
  // 做完了但计划没做完(被停了 / 出错了 / AI 提前收工):计划留在台面上,让人看得到停在哪一步
  const unfinishedPlan = !isActive && plan && plan.total > 0 && !plan.complete ? plan : null

  // 有没有可展开的步骤。**没有步骤也照样画这条线** —— 模型直接作答、只出了一件成品、
  // 或者 prompt 发出去 AI 服务就报错,这些轮次同样需要"处理到此为止"的收口:线上是读数、
  // 线下是内容。区别只在于此时它不是控件,只是一行读数(没有 chevron、点了也没反应)。
  // 只列了计划、没有别的步骤的一轮：计划全做完时也能点开（里面是一句「计划 N 项全部完成」）
  const expandable = items.length > 0 || !!plan?.complete

  // 真实耗时优先用整轮(agent 开跑→最终回答落地);回落到过程消息内部首末。
  // 进行中用 nowTs 持续增长;完成后用 turnEndTs 定格。
  // 起点/终点都可能缺席:没有用户消息的轮次(定时任务 / 主动问候)既没有 turnStartTs,
  // 零步骤分割线又让 messages 为空。以前这里写 `?? 0`,于是起点变成 1970 年,
  // 分割线写出「处理完成 29,783,645 分钟」。缺锚就**不报秒数**,而不是报一个荒谬的数。
  const procStart = messages[0]?.timestamp
  const procEnd = messages[messages.length - 1]?.timestamp ?? procStart
  const startTs = turnStartTs ?? procStart
  const endTs = isActive ? nowTs : (turnEndTs ?? procEnd)
  const durationMs =
    startTs !== undefined && endTs !== undefined ? Math.max(0, endTs - startTs) : null

  const handleToggle = () => {
    userToggled.current = true
    setExpanded(v => !v)
  }

  // <1s 完成时不写秒数("处理完成 0 秒"看着像消息丢了),但**文字必须还在**:
  // 早先的做法是给整个标签打 opacity-0,结果展开态只剩一个孤零零的 chevron 浮在那儿,
  // 没有任何东西说明它是干什么的 —— 少一个秒数,不该换来一个无主的控件。
  const durationLabel =
    durationMs === null ? '' : formatProcessDuration(durationMs, i18n.resolvedLanguage || i18n.language, t)
  const label = isActive && awaitingUser
    ? t('chat.process.waitingForYou')
    : awaitingModel
    ? durationMs === null
      ? t('chat.process.connecting')
      : t('chat.process.waitingForModelWithDuration', { duration: durationLabel })
    : isActive
      ? durationMs === null
        ? t('chat.process.processing')
        : t('chat.process.processingWithDuration', { duration: durationLabel })
      : interrupted
        ? durationMs === null || durationMs < 1000
          ? t('chat.process.interruptedNoDuration')
          : t('chat.process.interruptedWithDuration', { duration: durationLabel })
      : durationMs === null || durationMs < 1000
        ? t('chat.process.completedNoDuration')
        : t('chat.process.completedWithDuration2', { duration: durationLabel })

  // 一行过程:聚合行(同文件多次改 / 档案 / 探索 / 命令 / 思考)或单条
  const lastId = messages[messages.length - 1]?.id
  const renderItem = (item: ProcessRenderItem): React.ReactNode => {
    // 连续同文件 edit/write ≥2 次 → 聚合成"文件 ×N"芯片行
    if (item.kind === 'file-group' && item.items.length > 1) {
      return <FileEditGroup key={item.items[0].id} path={item.path} items={item.items} roleIcon={roleIcon} />
    }
    // 同一份长期档案翻了多份 → 一行"教学风格 · 小学语文 · 3 份"
    if (item.kind === 'archive-group' && item.items.length > 1) {
      return <ArchiveReadGroup key={item.items[0].id} info={item.info} items={item.items} roleIcon={roleIcon} />
    }
    // 相邻的探索步骤(读文件/找文件/搜网页)合并成一行——过程栏最碎的一类,不铺流水账。
    // **只有 ≥2 条才聚合**:一条 read 折成"探索 · 1 文件"是净亏 —— 收起态连文件名都没有,
    // 非点开不可;而同一个文件的一次 edit 仍然直接显示卡片(file-group 也要求 >1)。
    // 三种聚合行的门槛就此一致。
    if (item.kind === 'explore-group' && item.items.length > 1) {
      return (
        <ExploreGroup
          key={item.items[0].id}
          files={item.files}
          searches={item.searches}
          items={item.items}
          roleIcon={roleIcon}
        />
      )
    }
    // 相邻的几条命令并成一行;只有一条就直接画那一条(三种聚合行同一个门槛)
    if (item.kind === 'command-group' && item.items.length > 1) {
      return <CommandGroup key={item.items[0].id} items={item.items} />
    }
    // 连续 thinking 合并成一行折叠——思考内容量大,默认收起,点开看全文
    if (item.kind === 'think-group') {
      return <ThinkGroup key={item.items[0].id} items={item.items} isActive={isActive} />
    }
    const m = item.kind === 'single' ? item.m : item.items[0]
    // tool/search/code 保留各自单层卡片(有长输出值得折叠)
    return (
      <MessageBubble
        key={m.id}
        message={m}
        roleIcon={roleIcon}
        isLastStreaming={isActive && m.id === lastId}
        inProcess
      />
    )
  }

  // Claude 风计时分割线:左对齐的一行元信息 + 下方一条贯通细线。
  //  - 执行中:纯状态行,时长扫光,**没有展开控件**(整行不是按钮、不响应点击)。步骤本来就
  //    全程铺开着,此时给一个"展开"入口只会误导;focus 也不在这时收起任何东西。
  //  - 执行完:安静的灰字,hover/键盘聚焦时整行提亮 + chevron 从文字后面浮现,这才是可点的
  //    收展入口。展开着箭头常显(它就是「收起」),收着时只在 hover 时才有(见文件头 chevron 显隐规范)。
  // 外层刻意不套 max-w-msg:横线是"整栏的收口",要横穿整个消息列;里面的每一步各自带
  // max-w-msg(与台面上的消息同宽),不会因此变宽。
  return (
    <div className="mb-msg" data-testid="process-group">
      {isActive ? (
        <div
          className="flex items-center w-full py-0.5 text-chat-meta text-ink-secondary"
          data-testid="process-group-toggle"
          data-active="true"
          data-awaiting-user={awaitingUser || undefined}
        >
          <span className={awaitingUser ? undefined : 'sw-loading-shimmer'}>{label}</span>
        </div>
      ) : !expandable ? (
        // 无步骤可展开:同一套安静灰字,但不是按钮 —— 不给 hover 提亮、不给 chevron,
        // 免得诱着人去点一个点开是空的东西(与 ThinkGroup 的空思考同一条规矩)。
        <div
          className="flex items-center w-full py-0.5 text-chat-meta text-surface-300 dark:text-surface-500"
          data-testid="process-group-toggle"
          data-expandable="false"
        >
          <span>{label}</span>
        </div>
      ) : (
        <button
          onClick={handleToggle}
          className="group/proc flex items-center gap-1.5 w-full py-0.5 text-left text-chat-meta transition-colors text-surface-300 dark:text-surface-500 hover:text-ink-secondary"
          data-testid="process-group-toggle"
          aria-expanded={expanded}
        >
          <span>{label}</span>
          {/* 展开着的时候箭头常显:它就是「收起」的入口,点开的地方就能收回去;收着时照旧指过去才出现 */}
          <ToggleChevron
            open={expanded}
            className={expanded ? '' : 'opacity-0 group-hover/proc:opacity-100 group-focus-visible/proc:opacity-100'}
          />
        </button>
      )}
      {/* 收口横线:在元信息行下方贯通整列 —— 线以下是本轮的结论与成品 */}
      <div className="mt-1.5 h-px w-full bg-border" aria-hidden data-testid="process-group-rule" />

      {/* 做完了但计划没做完:留在台面上(不随过程一起收起) */}
      {unfinishedPlan && (
        <div className="pt-2 max-w-msg" data-testid="process-plan-unfinished">
          <PlanBlock plan={unfinishedPlan} />
        </div>
      )}

      {/* 收起 / 展开有过渡：做完那一下清单是「收拢」的，不是整块消失、下面的回答猛地跳上来 */}
      <Collapse open={expanded && expandable}>
        {/* 过程栏里的步骤是**清单**不是消息:各张卡自带的 mb-msg(消息间距)在这里太松,
           压到 mb-1,一屏能看完一轮做过什么。后代选择器天然比卡片自己的单类选择器更具体,
           不需要 !important。上边距用内边距给：外边距收不进高度过渡里。 */}
        <div className="pt-2 max-w-msg space-y-1 [&_.mb-msg]:mb-1" data-testid="process-steps">
          {/* 执行中：计划钉在输入框上方（PlanStrip），这里只有收起来的前面那一截和最近几步 */}
          {/* 做完后点开:先一句「一共做了什么」,再是清单 */}
          {!isActive && (digest.steps > 0 || plan?.complete) && (
            <div className="pl-3 pb-0.5 text-chat-meta text-ink-tertiary" data-testid="process-digest">
              {[
                digest.steps > 0 ? t('chat.process.digest.steps', { count: digest.steps }) : '',
                digestText(digest, t),
                plan?.complete ? t('chat.process.plan.allDone', { count: plan.total }) : ''
              ].filter(Boolean).join(' · ')}
            </div>
          )}
          {/* 做完的计划回到这一轮里：点开过程能翻到当时列的那几步 */}
          {!isActive && plan?.complete && <PlanBlock plan={plan} />}
          {earlier.length > 0 && <EarlierGroup items={earlier} renderItem={renderItem} />}
          {rows.map(renderItem)}
        </div>
      </Collapse>
    </div>
  )
}

/**
 * 已完成 turn 的过程组内容不会再变,但活跃 turn 的每个流事件都会让 ChatPanel 重渲染、
 * groupTurns 重建所有 messages 子数组——逐元素引用比较(chatStore 更新保留未变消息对象
 * 的引用)让历史过程组整组跳过,重渲染成本不再随会话长度线性增长。对齐 MessageBubble
 * 已有的 memo + 自定义比较器模式。
 */
function processGroupPropsEqual(prev: ProcessGroupProps, next: ProcessGroupProps): boolean {
  if (
    prev.isActive !== next.isActive ||
    prev.roleIcon !== next.roleIcon ||
    prev.turnStartTs !== next.turnStartTs ||
    prev.turnEndTs !== next.turnEndTs ||
    prev.defaultExpanded !== next.defaultExpanded ||
    prev.awaitingModel !== next.awaitingModel ||
    prev.awaitingUser !== next.awaitingUser ||
    prev.interrupted !== next.interrupted
  ) return false
  if (prev.messages === next.messages) return true
  if (prev.messages.length !== next.messages.length) return false
  for (let i = 0; i < prev.messages.length; i++) {
    if (prev.messages[i] !== next.messages[i]) return false
  }
  return true
}

export const ProcessGroup = memo(ProcessGroupComponent, processGroupPropsEqual)
