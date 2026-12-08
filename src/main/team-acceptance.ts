/**
 * 项目对话的交付卡关：这一轮自己动过文件、出了成品，收尾时就复用 /goal 的那套「判定器 + 续跑」——
 * 拿主人的原话对回复里的依据，说"做完了"却没有依据、又没说明没验的，不让它停在"完成"上。
 *
 * 判据只有对所有活都成立的那一条（所有者 2026-12-05「硬规则只为安全、边界、成本」，诚实可以卡）：主人原话里的每一点，
 * 回复里要么有真跑过 / 真打开用过的依据，要么明说没验 / 没做。不要求先写 ACCEPTANCE.md，也不要求一定是验收帮手验的。
 * ACCEPTANCE.md 是可选的：写了（任务在任务文件夹、老话题在共享文件夹、主对话在那件活的子文件夹），就和原话一起当尺子；
 * 比这条对话还早写的当作之前的活留下的，不用。主人不要这道检查，就在它第一行写「免验收」。
 *
 * 只在"这一轮出过成品"时生效：这一轮调过会落文件的工具（写 / 改 / 命令行 / 子代理 / 出文档，名单在 shared/turn-outputs.ts），
 * 并且出了能打开来用 / 给人看的文件（类型表也在那里，和对话里的成果卡同一份）或对话里的预览 / 文档。
 * 纯问答、纯分派（team_thread 不在名单里）、只写笔记不触发；这一轮一个落文件的工具都没调过，共享文件夹里同一时段冒出来的东西是同项目别的对话做的，也不触发。
 * 主对话：成品只认共享文件夹里、不在任何任务文件夹里的（同时在跑的任务写的不算它的）；主对话直接改主人仓库里的代码不触发
 * （它没有副本可比，和编码助手一致），共享文件夹里的代码仓库也不算成品（team-store listTeamOutputs 的 outside）。
 *
 * 【能力拐杖，登记在 mechanism-registry.md】模型若总能自己把关到位就不需要它。日落条件 / 退出方式见台账：
 * ACCEPTANCE.md 第一行写「免验收」即关；评测里"带卡关"不再比"不带"多拦下问题时整段删。
 */
import { readFileSync, statSync } from 'fs'
import { join, relative, sep } from 'path'
import type { ConversationGoal, GoalCheckResult } from './goal-checker'
import { listTeamOutputs, readTeam } from './team-store'
import { CHAT_DELIVERABLE_TOOLS, FILE_PRODUCING_TOOLS, isDeliverableFile } from '../shared/turn-outputs'

export const ACCEPTANCE_FILE = 'ACCEPTANCE.md'
/** 一轮里最多被判定器打回几次。打回一次 = 多跑一段，所以给得紧；runtime 另有"连续 3 次"的总闸 */
export const ACCEPTANCE_MAX_TURNS = 3
const ACCEPTANCE_TEXT_MAX = 4000

/** 主人不想要这套卡关：在 ACCEPTANCE.md 第一行写上这三个字 */
const OPT_OUT = '免验收'

const RULES = [
  '这一轮交了成品。收尾前拿主人的原话检查（下面附了原话的以附的为准，没附就看对话里主人说的）；有完成标准（ACCEPTANCE.md）的，也对照它：',
  '主人要的每一点，回复里要么有真跑过 / 真打开用过的依据——命令或测试的输出、render_artifact 的操作记录、验收帮手的结论——要么明说这一点没验 / 没做。',
  '成品本身没法跑（比如一段文字），对照原话逐点说明写到了哪里就行。',
  '作者自己一句"已完成"不算依据；还有没解决的阻断问题不算完成；比原话少做的部分，回复里要单独列出来。'
]

export interface AcceptanceTurn {
  /** 这一轮开跑的时刻（毫秒） */
  startedAt: number
  /** 这一轮调过的工具（runtime 收集的那份，含续跑） */
  toolCalls: ReadonlyArray<{ toolName: string; isError?: boolean }>
  /** 这条对话开始的时刻（会话建立时间）；比它早的 ACCEPTANCE.md 当作别的活留下的。不知道就不判 */
  topicStartedAt?: number
  /** 这条对话是主对话开出来的任务时，它自己的文件夹：完成标准和成品都只认这里面的（同时在跑的任务互不串） */
  folder?: string
  /** 这条对话是项目的主对话时，项目里各任务的文件夹：主对话的成品只认共享文件夹里、不在这些文件夹里的 */
  taskFolders?: readonly string[]
  /** 改代码仓库的任务：这一轮在它的仓库副本里改过代码（team-repo.ts taskRepoChanged） */
  codeChanged?: boolean
  /** 主人的原话（任务：开任务时存进记录的；主对话：这一轮开跑时记下的最近几句；老话题：他在这条对话里最近那句） */
  ownerWords?: string
}

const clip = (text: string): string => text.length > ACCEPTANCE_TEXT_MAX ? `${text.slice(0, ACCEPTANCE_TEXT_MAX)}\n…（已截断）` : text

/** 这个文件夹里的 ACCEPTANCE.md；没有、或者比这条对话还早写的（之前的活留下的），就是空串 */
function readStandard(dir: string, topicStartedAt?: number): string {
  const file = join(dir, ACCEPTANCE_FILE)
  try {
    if (topicStartedAt !== undefined && statSync(file).mtimeMs < topicStartedAt) return ''
    return readFileSync(file, 'utf-8').trim()
  } catch { return '' }
}

/** 主对话里一件活的文件夹：共享文件夹下的第一层（直接放在共享文件夹里的，就是共享文件夹本身） */
function workFolderOf(shared: string, path: string): string {
  const first = relative(shared, path).split(sep)
  return first.length > 1 ? join(shared, first[0]) : shared
}

/**
 * 这一轮要不要卡关；要就给出一个只活在这一轮里的目标（不落盘、不进 /goal 的界面）。
 */
export function teamAcceptanceGoal(teamId: string, turn: AcceptanceTurn, now: number = Date.now()): ConversationGoal | undefined {
  // 评测对照用的总开关：台账里这条拐杖的日落条件就是"带卡关不再比不带多拦下问题"，得有办法跑"不带"的那一组。
  // 提示词不变，关掉的只是代码里这道闸
  if (process.env.OPENPIPAL_TEAM_ACCEPTANCE === 'off') return undefined
  if (!turn.toolCalls.some(call => FILE_PRODUCING_TOOLS.includes(call.toolName))) return undefined
  const shared = readTeam(teamId)?.sharedDir
  if (!shared) return undefined
  // 成品有三种落法：写进文件夹的文件（留 2 秒余量：文件系统时间戳和进程时钟不完全对齐）、直接出在对话里的预览 / 文档、改代码任务的提交。
  // 文件夹只认时间：同项目另一个老话题同一时段也在写成品时会算到这一轮头上——前提是这一轮自己也动过文件，这个余量接受
  const files = listTeamOutputs(teamId, turn.startedAt - 2000, Infinity, [], turn.folder, turn.taskFolders)
    .filter(output => isDeliverableFile(output.rel))
  const produced = turn.codeChanged || files.length > 0
    || turn.toolCalls.some(call => !call.isError && CHAT_DELIVERABLE_TOOLS.includes(call.toolName))
  if (!produced) return undefined
  // 完成标准（可选）写在哪：任务 = 任务文件夹；老话题 = 共享文件夹；主对话 = 这一轮成品所在的那件活的文件夹
  const folders = turn.taskFolders ? Array.from(new Set(files.map(file => workFolderOf(shared, file.path)))) : [turn.folder ?? shared]
  const standards = folders.map(dir => ({ dir, text: readStandard(dir, turn.topicStartedAt) })).filter(standard => standard.text)
  if (standards.some(standard => standard.text.split('\n')[0].includes(OPT_OUT))) return undefined
  const text = [
    ...RULES,
    ...(turn.taskFolders ? ['这是项目的主对话：交给任务去做的那部分不算这一轮的，回复里说了交给哪条任务就行。'] : []),
    ...(turn.ownerWords ? ['', '主人的原话（App 原样取出；他一次可能交代了几件事，只看和这一轮成品有关的）：', clip(turn.ownerWords)] : []),
    ...standards.flatMap(standard => ['', `完成标准（${relative(shared, join(standard.dir, ACCEPTANCE_FILE)) || ACCEPTANCE_FILE}）：`, clip(standard.text)]),
    ...(standards.length ? ['', '（完成标准要是写的是别的东西、不是这一轮交的这件，就不用它，只按主人的原话判。）'] : [])
  ]
  return { text: text.join('\n'), maxTurns: ACCEPTANCE_MAX_TURNS, turnsUsed: 0, status: 'active', createdAt: now }
}

/** 被判定器打回时给做的 AI 的话：说清差哪几点、怎么补、实在补不了怎么收场。请不请验收帮手由它自己定 */
export function buildAcceptanceHint(goal: ConversationGoal, check: GoalCheckResult): string {
  return `[验收卡关] 还不能按"完成"交付（第 ${goal.turnsUsed}/${goal.maxTurns} 次提醒）。

差在：${check.reason || '主人要的还有几点没有依据'}

把差的这几点补上依据：真跑一遍、真打开用一遍，把看到的结果写进回复；之前已经验过、之后没再改的，把当时的结果原样引出来——检查只看对话里的文字，一句"已验过"不算。
确实验不了或这一版做不到的，直接告诉主人是哪几点、为什么——如实说清楚就可以收尾，不用硬凑"全部通过"。`
}
