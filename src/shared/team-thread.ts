/**
 * 团队（界面上叫「项目」）的新形态（所有者 2026-11-14 拍板，对照 Claude Code Projects 2026-09 改版）：
 * 一个团队（频道）一条**主对话**，主人什么都发到这里；AI 在主对话里当协调者——小事当场答，
 * 要动手的活开成一条**任务**（一条独立的团队对话，同一个 AI 在里面从头做到尾），任务做完把汇报发回主对话。
 * 协调者只看汇报，不看任务的每一步；任务之间互不等待。2026-12-01 起没有成员和组长：主对话和任务是同一个 AI。
 *
 * 这个文件是主进程和渲染层共用的形状：会话 config 上的两个标记、三种消息（交给任务的话、发回的汇报、自动化到点发来的）、任务归到哪一组。
 */

/** 主对话开任务时发到任务对话里的第一条消息 */
export const THREAD_BRIEF_KIND = 'thread-brief'
/** 任务做完后发回主对话的汇报（几条任务同时做完会并成一条） */
export const THREAD_REPORT_KIND = 'thread-report'
/**
 * 任务断线后在等着自动接着跑（main/team-threads.ts）：conv:peer-turn 带上这个来源，界面只让正开着它的重载（看得到落了盘的那部分和那条出错），
 * 不点亮未读——这时不用主人做什么，左栏不该亮"要你看看"的红点
 */
export const THREAD_RETRY_WAIT_FROM = 'thread-retry-wait'
/** 任务卡在只有主人能给的东西上：最后一条回复的第一行以它开头（能力拐杖，见 mechanism-registry） */
export const THREAD_BLOCKED_MARK = 'BLOCKED:'
/**
 * 同时跑的任务数上限（main/team-threads.ts 排队用）。放在这里是因为主对话的提示词（team-store）也要报这个数，
 * 而 team-store 不能反过来引用 team-threads（会成环）
 */
export const MAX_PARALLEL_THREADS = 3

/** 会话 config.teamThread：这条团队对话是哪条主对话开出来的任务，以及它最近一次跑完的结果 */
export interface TeamThreadRecord {
  /** 主对话 id */
  parent: string
  /** 这条任务自己的文件夹（共享文件夹下）：成果和完成标准都放这里，同时在跑的任务互不踩 */
  folder?: string
  // 2026-12-05 前还有 light（开任务时定成小活、不过卡关）：拿掉了，老记录里的 light: true 不读，当普通任务
  /** 改代码仓库的任务：自己的仓库副本（任务文件夹里一个独立的仓库）在哪、哪条分支、从哪个提交开始（main/team-repo.ts 建的） */
  repo?: { root: string; dir: string; branch: string; base: string; leftOut?: number }
  /** 主人在主对话里的原话（开任务和发跟进时由代码取，main/team-threads.ts noteOwnerWords）：交给验收帮手当第一把尺子，做的那条任务改不了 */
  ownerWords?: string
  /** 改代码仓库的任务：最近一次试合并的结论（main/team-repo.ts checkTaskMerge）。不随每轮清掉：它说的是分支，不是这一轮 */
  merge?: TaskMergeCheck
  /** 最近一次无人值守跑完的结果；一次都没跑完时没有 */
  outcome?: 'reported' | 'blocked' | 'failed'
  /** 一句话：汇报的开头 / 卡在哪 / 出了什么错 */
  note?: string
  reportedAt?: number
  /** 这次结果进了主对话的时间；有结果却没有它 = App 退出时汇报还没送到，下次启动补记 */
  deliveredAt?: number
  /** 主人或主对话标成「已完成」的时间 */
  resolvedAt?: number
}

/**
 * 把任务分支合进主人仓库当前版本会怎样（不碰任何工作区，只在源仓库里算）。
 * head / tip 是查的那一刻主人的 HEAD 和任务分支各在哪个提交：和现在的不一样，这份结论就过期了。
 * tip 也是 App 最后一次带到主人仓库里的任务分支位置（没查成时原样留着上一次的）：主人那边的分支不在这里，说明是主人自己挪过，不覆盖。
 */
export interface TaskMergeCheck {
  head: string
  tip: string
  checkedAt: number
  /** clean 能干净合进去 / conflict 会冲突 / merged 已经合进去了 / empty 比起点一个新提交都没有 / error 没查成 */
  state: 'clean' | 'conflict' | 'merged' | 'empty' | 'error'
  /** 和主人的版本冲突的文件（state 为 conflict 时） */
  files?: string[]
  /** 副本里还有几处没提交的改动（不含被忽略的）：没提交的不算进试合并 */
  uncommitted?: number
  /** 同一个仓库下、同一个项目里还没结束的别的任务分支，和它两两试合并会冲突的 */
  clashes?: Array<{ threadId: string; branch: string; files: string[] }>
  /** state 为 error 时：为什么没查成 */
  error?: string
}

/** 一条正在跑（或排着队）的任务，界面要看的现场：交来的话、已经走了几步、最近几步是什么 */
export interface ThreadLive {
  /** 真正开跑的时刻；还在排队时没有 */
  startedAt?: number
  /** 这一次交来的话（正文） */
  brief: string
  /** 一共走了几步（一次工具调用算一步） */
  count: number
  /** 最近的过程，按先后：它说的一段话（text），或一步工具调用（tool，带得出来的话还有文件路径、是哪个帮手在做） */
  steps: ThreadLiveStep[]
}

export interface ThreadLiveStep { tool?: string; text?: string; path?: string; actor?: string }

/** team_thread 的 start 成功后放进工具结果 details.args 的那一小块：界面据此在主对话里画一张能点开的任务卡 */
export interface StartedThread { id: string; title: string }

/** 总览里的四组 */
export type ThreadGroup = 'waiting' | 'review' | 'working' | 'resolved'

/** 汇报过了、之后这么久没人再动它：自动归到「已完成」（Claude Projects 文档："automatically after a week with no activity"） */
export const THREAD_IDLE_RESOLVE_MS = 7 * 24 * 3600 * 1000

/**
 * 任务归到哪一组（渲染时现算，不落盘）：
 *   正在跑 / 排着队 → 进行中；标了完成 → 已完成；卡住、出错、上次没跑完（App 中途退出）→ 等你处理；汇报过了 → 可以验收
 *   汇报过了、一周没动静 → 也算已完成。只收「可以验收」的：卡住和出错的并没有做完，不替主人标成完成。
 *   lastActiveAt 是这条任务对话最后一次变动的时间（新消息、重新打开都会更新它），所以点「重新打开」就回到「可以验收」，不用另记一笔。
 */
export function threadGroup(record: Pick<TeamThreadRecord, 'outcome' | 'resolvedAt'>, busy: boolean, asking = false, lastActiveAt?: number, now = Date.now()): ThreadGroup {
  // 跑到一半停在一张"要你同意"的卡上：人不点它就一直等，这也是在等你
  if (busy) return asking ? 'waiting' : 'working'
  if (record.resolvedAt) return 'resolved'
  if (record.outcome !== 'reported') return 'waiting'
  return lastActiveAt !== undefined && now - lastActiveAt > THREAD_IDLE_RESOLVE_MS ? 'resolved' : 'review'
}

export const THREAD_GROUP_LABEL: Record<ThreadGroup, string> = {
  waiting: '等你处理',
  review: '可以验收',
  working: '进行中',
  resolved: '已完成'
}

const NOTE_CHARS = 120

/** 从任务最后一条回复里读出结果：第一行是 BLOCKED: 就是卡住了，否则算汇报 */
export function parseThreadReply(reply: string): Pick<TeamThreadRecord, 'outcome' | 'note'> {
  const first = reply.split('\n').map(line => line.trim()).find(Boolean) ?? ''
  const blocked = first.toUpperCase().startsWith(THREAD_BLOCKED_MARK)
  // 这一行会进任务列表和系统通知，两处都不渲染 Markdown：加粗和行内代码的记号去掉，不然主人看到的是一串星号
  const note = (blocked ? first.slice(THREAD_BLOCKED_MARK.length).trim() : first).replace(/^[#>*\-\s]+/, '').replace(/\*\*|`/g, '')
  return { outcome: blocked ? 'blocked' : 'reported', note: note.length > NOTE_CHARS ? `${note.slice(0, NOTE_CHARS)}…` : note }
}

// ---- 开任务的那条消息 ----

// 2026-12-01 之前写的是「组长交来的任务」：老任务里的消息照样认得出来
const BRIEF_HEADER = /^\[(?:组长|主对话)交来的任务 · (.+?)\]\n/
const BRIEF_FOOTER = /\n（这条任务[^\n]*）$/

export function composeThreadBrief(title: string, brief: string, folder: string, repo?: { dir: string; branch: string; base: string; leftOut?: number }): string {
  return [
    `[主对话交来的任务 · ${title}]`,
    brief.trim(),
    `（这条任务由你负责到底，主人不在这里盯着。${repo
      ? `代码在 ${repo.dir}——这是你自己的仓库副本，也是你现在的工作目录，分支 ${repo.branch}，从提交 ${repo.base.slice(0, 10)} 开始${repo.leftOut ? `（有 ${repo.leftOut} 个 dotenv 类文件没放进来：密钥类文件不对 AI 开放，别去找，也别当成被删了；验收缺它就如实说）` : ''}；完成标准、截图这类放任务文件夹 ${folder}`
      : `成果放进任务文件夹 ${folder}——它就是你现在的工作目录`}（共享文件夹里别的东西可以读，别的任务的文件不要改）。` +
    `做完后最后一条回复就是发回主对话的汇报：做成了什么、成果在哪、哪些没做。卡在只有主人能给的东西上（账号、素材、决定），最后一条回复的第一行写 ${THREAD_BLOCKED_MARK} 加上你要什么。）`
  ].join('\n')
}

/** 主对话对一条已有任务的跟进（补要求、退回返工、转达主人的答复） */
export function composeThreadFollowUp(title: string, text: string): string {
  return [
    `[主对话交来的任务 · ${title} · 跟进]`,
    text.trim(),
    `（这条任务照旧由你负责到底：做完后最后一条回复就是发回主对话的汇报；卡在只有主人能给的东西上，第一行写 ${THREAD_BLOCKED_MARK} 加上你要什么。）`
  ].join('\n')
}

/** 界面用：只显示正文，标题另起 */
export function parseThreadBrief(content: string): { title: string; body: string } | null {
  const head = BRIEF_HEADER.exec(content)
  if (!head) return null
  return { title: head[1], body: content.slice(head[0].length).replace(BRIEF_FOOTER, '') }
}

// ---- 团队的自动化到点时发进主对话的那条消息 ----
// 落盘仍是 task-trigger（不是主人说的话：自动审核、规则匹配、记忆提取都不把它当主人原话）；
// 第一行带上自动化的名字，主对话知道是谁发来的，界面据此标出来源（普通对话里的 task-trigger 没有这个头，照旧不上屏）

const AUTOMATION_HEADER = /^\[自动化 · (.+?)\]\n/

export function composeAutomationTrigger(name: string, prompt: string): string {
  return `[自动化 · ${name}]\n${prompt}`
}

export function parseAutomationTrigger(content: string): { name: string; body: string } | null {
  const head = AUTOMATION_HEADER.exec(content)
  return head ? { name: head[1], body: content.slice(head[0].length) } : null
}

// ---- 发回主对话的汇报 ----

export interface ThreadReport {
  threadId: string
  title: string
  outcome: NonNullable<TeamThreadRecord['outcome']>
  /** 任务最后一条回复（已截断），或出错原因 */
  text: string
}

const OUTCOME_LABEL: Record<ThreadReport['outcome'], string> = { reported: '做完了', blocked: '卡住了，等主人', failed: '出错停了' }
// 2026-12-01 之前标题和结果之间还夹着做这条任务的成员名：老汇报照样拆得开，成员名不要了
const REPORT_HEADER = /^\[任务汇报 · (.+?)(?: · .+?)? · (做完了|卡住了，等主人|出错停了) · 任务 id ([0-9a-zA-Z-]+)\]$/

/** 汇报后面跟的那句话：任务自己做完发回来的（主对话要接着处理） / 只是记一笔（主人已经在场，或补记上次没送到的） */
const REPORT_FOOTER = {
  act: '（以上是任务自己发回来的汇报，不是主人的话。对照主人要的东西看：够了就用几句话把结果告诉主人；还差的用 team_thread 的 send 发回那条任务说清差什么；卡在主人身上的就问主人。）',
  owner: '（以上是主人刚才直接在任务里处理之后的结果，记在这里让你知道进展；主人已经看过，不用再转述给他。）',
  recovered: '（以上是上次退出 App 时还没送到的任务结果，补记在这里；主人下次发话时一并考虑。）',
  paused: '（以上是项目暂停期间到的任务结果，记在这里；主人让项目继续之后发话时一并考虑。）'
} as const
export type ThreadReportFooter = keyof typeof REPORT_FOOTER
/** 尾巴那句话一律是「（以上是…）」一整行：按形状认，措辞改过的老汇报也拆得干净 */
const isReportFooter = (line: string): boolean => line.startsWith('（以上是') && line.endsWith('）')

export function composeThreadReports(reports: ThreadReport[], footer: ThreadReportFooter = 'act'): string {
  const blocks = reports.map(r => `[任务汇报 · ${r.title} · ${OUTCOME_LABEL[r.outcome]} · 任务 id ${r.threadId}]\n${r.text.trim()}`)
  return [...blocks, REPORT_FOOTER[footer]].join('\n\n')
}

/** 界面用：把一条汇报消息拆回每条任务一段 */
export function parseThreadReports(content: string): Array<Pick<ThreadReport, 'threadId' | 'title' | 'text'> & { outcomeLabel: string }> {
  const out: Array<Pick<ThreadReport, 'threadId' | 'title' | 'text'> & { outcomeLabel: string }> = []
  let current: (typeof out)[number] | null = null
  for (const line of content.split('\n')) {
    const head = REPORT_HEADER.exec(line)
    if (head) {
      current = { title: head[1], outcomeLabel: head[2], threadId: head[3], text: '' }
      out.push(current)
    } else if (current && !isReportFooter(line)) {
      current.text += (current.text ? '\n' : '') + line
    }
  }
  return out.map(r => ({ ...r, text: r.text.trim() }))
}
