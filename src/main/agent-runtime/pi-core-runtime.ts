import {
  Agent,
  type AgentMessage
} from '@earendil-works/pi-agent-core'
import { createActionReviewer, isActionReviewEnabled, readActionReviewNotes } from '../action-reviewer'
import {
  contentText,
  type AssistantMessage,
  type ImageContent,
  type Model,
  type Models
} from '@earendil-works/pi-ai'
import { createHash } from 'crypto'
import { resolveExecutionRoleName } from '../agent-overrides'
import { formatModelStallNotice } from '../../shared/runtime-notice'
import {
  adaptModelRequestPayload,
  describeRequestThinking,
  buildModelFromConfig,
  resolveAuxThinkingLevel,
  resolveConversationModelConfig,
  resolveThinkingOffLevel,
  supportsEffortDial,
  withSessionStreamOptions,
  type ModelConfig
} from '../config-manager'
import { createStableContextTransform } from '../context-window-policy'
import {
  EMPTY_COMPLETION_RETRY_PROMPT,
  isContextOverflowCompletion,
  isEmptySuccessfulAssistantMessage
} from '../empty-completion-guard'
import {
  buildContinuationHint,
  checkGoal,
  type ConversationGoal,
  type GoalCheckerLLM
} from '../goal-checker'
import { buildAcceptanceHint, teamAcceptanceGoal } from '../team-acceptance'
import {
  compactHistoryForModel,
  getContextBudget,
  recordMeasuredPromptTokens
} from '../history-compactor'
import { PiEventAdapter } from '../pi-event-adapter'
import type { PermissionHandler } from '../pi-security'
import { resolveCacheRetentionForModel } from '../prompt-cache-fifo'
import { createStallWatchdog, resolveModelStallTimeoutMs } from '../stall-watchdog'
import { measureToolTrail } from '../tool-trail'
import { appendUsageRecord, type RuntimeTurnPhase } from '../usage-log'
import type { StreamBoundaryPhase, StreamRetryInfo } from '../isolated-stream-signal'
import { AsyncQueue } from './async-queue'
import type {
  AgentEvent,
  AgentOverrides,
  ChatMessage,
  ChatSource,
  RunningAgentHandle,
  RuntimeUserInput,
  OpenPipalAgentRuntime
} from './contracts'
import {
  buildRuntimeContextPrompt,
  convertHistoryToPiMessages,
  runtimeInputToPrompt
} from './pi-message-conversion'
import { createOpenPipalPiCoreModels } from './pi-core-models'
import { buildPiCoreAgentTools } from './pi-core-tool-bridge'
import {
  composePiCoreAfterToolCall,
  composePiCoreBeforeToolCall,
  isPiAgentEvent,
  PiCoreToolAuthorizer
} from './pi-core-tool-adapter'
import { hasHandlers, runAgentEndHooks, runBeforeAgentStartHooks, type HookChain, type HookToolCaller } from '../hooks/hook-chain'
import { formatHookNoticeForModel, formatHookStatusForPrompt, loadActiveHooks, probeHookChanges, probeHookFileWrite, refreshHookSignatures, snapshotHookSignatures, type HookReportEntry, type HookScope } from '../hooks/hook-registry'
import { formatReconciledForModel, reconcileArtifactSidecarWrites, SIDECAR_WRITE_CHANNELS } from '../artifact-reconcile'
import { isRuleWriteActive, listPendingRuleDescriptions } from '../hooks/rule-writer'
import { createHookToolCaller } from '../hooks/hook-tool-bridge'
import type { AgentEndHookEvent, HookContext, HookToolCallRecord } from '../hooks/hook-types'
import {
  buildOpenPipalRuntimeContext,
  prepareOpenPipalSystemPrompt,
  resolveOpenPipalWorkingDirectory
} from './openpipal-prompt-core'
import { loadPiCoreSkillCatalog } from './pi-core-skills'
import { warmCliCache } from '../cli-registry'
import { openCloudExecutionTools } from './pi-core-execution-tools'
import { buildContextUsageSegments, buildSegmentBaseline } from '../context-usage-stats'

const MODEL_STALL_TIMEOUT_MS = resolveModelStallTimeoutMs(process.env.OPENPIPAL_STALL_TIMEOUT_MS)

interface PromptInput {
  text: string
  images?: ImageContent[]
  /**
   * 首条用户消息后追加的易变事实（时间/前台应用/产物清单）。作为独立 user 消息
   * 发送而不是拼进用户消息——prompt cache 按字节前缀匹配，拼接会让下一轮重放在
   * 该消息处失配、整轮工具流量 miss。只有本轮首条 prompt 携带；continuation 与
   * 空完成重试是内部脚手架，不带。
   */
  runtimeContext?: string
}

interface AgentBundle {
  agent: Agent
  prompt?: PromptInput
  dispose: () => void
}

interface UsageState {
  calls: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}

interface ActiveTurnObservation {
  sequence: number
  startedAt: number
  firstModelEvent: boolean
}

/** 本轮用户说的话：最后一条真正的用户消息（跳过 runtime-context 快照与任务触发这类内部消息） */
function lastUserPromptText(history: ChatMessage[]): string {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]
    if (message.role !== 'user') continue
    if (message.messageKind === 'runtime-context' || message.messageKind === 'task-trigger') continue
    return typeof message.content === 'string' ? message.content : ''
  }
  return ''
}

/**
 * 装配本轮生效的用户规则。加载失败不影响对话（fail-open），但每一条没生效的都要留证据。
 * 没有任何规则时 chain 为 undefined——下游代码路径与从前逐字节一致；report 是本会话装的那份清单，
 * 系统提示里的 <rules> 从它来（不读注册表的进程级快照——别的会话、规则页随时会覆盖那份）。
 */
async function resolveHookChain(
  ctx: Omit<HookContext, 'callTool' | 'store'>,
  conversationShort: string,
  callTool: HookToolCaller,
  scope: HookScope
): Promise<{ chain: HookChain | undefined; report: HookReportEntry[]; agentScanError?: string }> {
  let active: Awaited<ReturnType<typeof loadActiveHooks>>
  try {
    // 插件里的规则人人装；独立智能体自己 hooks/ 里的只在跑它时装（位置即范围）
    active = await loadActiveHooks(undefined, scope)
  } catch (error) {
    console.warn(`[Hooks] conv=${conversationShort} 规则加载异常，本轮不带规则：${safeErrorMessage(error)}`)
    return { chain: undefined, report: [] }
  }
  for (const failure of active.failures) {
    console.warn(`[Hooks] conv=${conversationShort} ${failure.id} 没生效：${failure.error}`)
  }
  const chain = active.hooks.length === 0 ? undefined : { hooks: active.hooks, ctx, callTool }
  if (chain) console.log(`[Hooks] conv=${conversationShort} 生效 ${active.hooks.length} 条规则：${active.hooks.map((hook) => hook.id).join(', ')}`)
  return { chain, report: active.report, agentScanError: active.agentScanError }
}

function splitUserMessage(message: AgentMessage | undefined): PromptInput | undefined {
  if (!message || message.role !== 'user') return undefined
  if (typeof message.content === 'string') return { text: message.content }
  if (!Array.isArray(message.content)) return undefined
  const text = message.content
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('\n')
  const images = message.content.filter((block: any): block is ImageContent => block?.type === 'image')
  return {
    text: text || (images.length > 0 ? '请分析这些图片' : ''),
    images: images.length > 0 ? images : undefined
  }
}

/** 团队验收卡关时，这一轮子代理（验收帮手）交回的报告和最后那条回复各给判定器多少字（其余消息照 compactTranscript 的默认） */
const ACCEPTANCE_EVIDENCE_CHARS = 4000

/**
 * 交给判定器的对话记录。工具结果标上是哪个工具的——判定器得分得清"验收帮手交回的报告"和"做的人自己说的"。
 * evidenceFrom：团队验收卡关时传这一轮第一条消息的下标。这一轮的子代理结果（subagent）和最后那条回复
 * 给足 4000 字、不受条数窗口限制：验收的逐条报告常有两三千字，截在 800 字判定器只看得到前两条，
 * 就会以"没证据"打回（2026-11-13 评测：团队 6/6 趟至少被打回一次，其中 4 趟打回后成品没改、只是重验）。
 * /goal 不传，照旧。
 */
function extractRecentForCheck(messages: AgentMessage[], evidenceFrom?: number): Array<{ role: string; content: string; maxChars?: number }> {
  let lastReply = -1
  if (evidenceFrom !== undefined) {
    for (let index = messages.length - 1; index >= evidenceFrom && lastReply < 0; index--) {
      const message = messages[index]
      if (message.role === 'assistant' && assistantText(message).trim()) lastReply = index
    }
  }
  return messages.flatMap((message: any, index) => {
    if (message.role === 'system') return []
    const isToolResult = message.role === 'toolResult' && typeof message.toolName === 'string'
    const evidence = evidenceFrom !== undefined && index >= evidenceFrom
      && (index === lastReply || (isToolResult && message.toolName === 'subagent'))
    return [{
      role: isToolResult ? `toolResult:${message.toolName}` : String(message.role),
      content: typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
              .map((block: any) => block.text)
              .join('\n') || '[non-text content]'
          : '',
      ...(evidence ? { maxChars: ACCEPTANCE_EVIDENCE_CHARS } : {})
    }]
  })
}

/**
 * 项目验收卡关要知道的几件事：这条对话什么时候开始的（认出之前的活留下的完成标准）、是不是一条任务（完成标准和成品只认它自己的文件夹）、
 * 是不是项目的主对话（成品只认不在任何任务文件夹里的）、主人的原话（任务存在记录里；主对话和老话题是这一轮开跑时记下的，
 * 放进目标文本是因为判定器只看最近 20 条消息，一轮做得长，主人开头那句会掉出窗口）。
 * 按需加载会话服务，普通对话走不到
 */
async function teamTopicOf(conversationId: string | undefined, teamId: string): Promise<{
  startedAt?: number; folder?: string; taskFolders?: string[]; ownerWords?: string; repo?: { root: string; dir: string; branch: string; base: string }
}> {
  if (!conversationId) return {}
  const { peekConversation } = await import('../conversation-service')
  const { ownerWordsOf, taskFoldersOf } = await import('../team-threads')
  const conversation = peekConversation(conversationId)
  const thread = conversation?.config?.teamThread
  return {
    startedAt: conversation?.createdAt,
    folder: thread?.folder,
    repo: thread?.repo,
    ...(conversation?.config?.teamMain ? { taskFolders: taskFoldersOf(teamId) } : {}),
    ownerWords: ownerWordsOf(conversationId)
  }
}

function findLastAssistantMessage(
  messages: readonly AgentMessage[],
  startIndex = 0
): AssistantMessage | undefined {
  for (let index = messages.length - 1; index >= startIndex; index--) {
    const message = messages[index]
    if (message?.role === 'assistant') return message
  }
  return undefined
}

/** 助手一条消息的正文（只取 text 块；思考与工具调用块不算） */
function assistantText(message: { content?: unknown }): string {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text as string)
    .join('\n')
}

function createAgentGoalChecker(
  models: Models,
  model: Model<any>,
  config: ModelConfig,
  /** 拿到判定器的原始回复（含用量）——记账用；出错的那次也给 */
  onReply?: (reply: AssistantMessage) => void
): GoalCheckerLLM {
  return async ({ systemPrompt, userPrompt, signal }) => {
    const thinking = resolveAuxThinkingLevel(config, model)
    const result = await models.completeSimple(
      model,
      {
        systemPrompt,
        messages: [{ role: 'user', content: userPrompt, timestamp: Date.now() }]
      },
      {
        apiKey: config.apiKey || undefined,
        cacheRetention: resolveCacheRetentionForModel(model),
        reasoning: thinking === 'off' ? undefined : thinking,
        signal,
        onPayload: (payload) => adaptModelRequestPayload(
          payload,
          config,
          thinking === 'off' ? undefined : { reasoningEffort: thinking }
        )
      }
    )
    onReply?.(result)
    if (result.stopReason === 'error' || result.stopReason === 'aborted') {
      throw new Error(result.errorMessage || `GoalChecker ${result.stopReason}`)
    }
    return contentText(result.content, '')
  }
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type RuntimeInputKind = 'steer' | 'followUp'

interface PendingRuntimeInput {
  kind: RuntimeInputKind
  input: RuntimeUserInput
  delivering: boolean
}

interface StableRunningHandleController {
  handle: RunningAgentHandle
  close: (reason?: string) => void
  flushPendingToAgent: (agent: Agent) => Promise<void>
  settleDeliveries: () => Promise<void>
  shiftPending: () => PendingRuntimeInput | undefined
}

function createInvalidHandleStateError(reason?: string): Error & { code: 'invalid_state' } {
  return Object.assign(
    new Error(reason || 'OpenPipal Agent run is no longer accepting steer or follow-up input'),
    { code: 'invalid_state' as const }
  )
}

function createStableRunningHandle(
  getAgent: () => Agent | undefined,
  isTurnActive: () => boolean,
): StableRunningHandleController {
  let accepting = true
  let closedReason: string | undefined
  const pending: PendingRuntimeInput[] = []
  const deliveries = new Set<Promise<void>>()

  const removePending = (item: PendingRuntimeInput): void => {
    const index = pending.indexOf(item)
    if (index >= 0) pending.splice(index, 1)
  }

  const deliver = (
    item: PendingRuntimeInput,
    agent: Agent
  ): Promise<void> => {
    item.delivering = true
    const prompt = runtimeInputToPrompt(item.input)
    try {
      const content: any[] = [{ type: 'text', text: prompt.text }]
      if (prompt.images?.length) content.push(...prompt.images)
      agent[item.kind]({ role: 'user', content, timestamp: Date.now() })
      removePending(item)
      return Promise.resolve()
    } catch (error) {
      item.delivering = false
      removePending(item)
      return Promise.reject(error)
    }
  }

  const route = (kind: RuntimeInputKind, input: RuntimeUserInput): void | Promise<void> => {
    if (!accepting) throw createInvalidHandleStateError(closedReason)

    // Queue first, before any await or Harness call. close() and shiftPending()
    // therefore see either the whole accepted input or none of it.
    const item: PendingRuntimeInput = { kind, input, delivering: false }
    pending.push(item)
    const agent = getAgent()
    if (!agent || !isTurnActive()) return
    const delivery = deliver(item, agent)
    deliveries.add(delivery)
    void delivery.then(
      () => { deliveries.delete(delivery) },
      () => { deliveries.delete(delivery) }
    )
    return delivery
  }

  const handle: RunningAgentHandle = Object.freeze({
    steer: (input: RuntimeUserInput) => route('steer', input),
    followUp: (input: RuntimeUserInput) => route('followUp', input)
  })

  const settleDeliveries = async (): Promise<void> => {
    while (deliveries.size > 0) {
      await Promise.allSettled(Array.from(deliveries))
    }
  }

  return {
    handle,
    close(reason?: string): void {
      if (!accepting) return
      accepting = false
      closedReason = reason
    },
    async flushPendingToAgent(agent: Agent): Promise<void> {
      await settleDeliveries()
      for (const item of [...pending]) {
        if (!item.delivering) await deliver(item, agent)
      }
    },
    settleDeliveries,
    shiftPending(): PendingRuntimeInput | undefined {
      const index = pending.findIndex((item) => !item.delivering)
      if (index < 0) return undefined
      return pending.splice(index, 1)[0]
    }
  }
}

export function createPiCoreAgentRuntime(): OpenPipalAgentRuntime {
  let permissionHandler: PermissionHandler | undefined

  return Object.freeze({
    kind: 'pi-core' as const,
    setPermissionHandler(handler: PermissionHandler): void {
      permissionHandler = handler
    },
    agentChat(
      history: ChatMessage[],
      signal?: AbortSignal,
      source: ChatSource = 'desktop',
      overrides?: AgentOverrides,
      onAgentReady?: (handle: RunningAgentHandle) => void
    ) {
      return runPiCoreAgentChat(history, signal, source, overrides, onAgentReady, permissionHandler)
    },
    testThinkingSupport
  })
}

export async function loadPiCoreAgentRuntime(): Promise<OpenPipalAgentRuntime> {
  return createPiCoreAgentRuntime()
}

async function* runPiCoreAgentChat(
  history: ChatMessage[],
  signal: AbortSignal | undefined,
  source: ChatSource,
  overrides: AgentOverrides | undefined,
  onAgentReady: ((handle: RunningAgentHandle) => void) | undefined,
  permissionHandler: PermissionHandler | undefined
): AsyncGenerator<AgentEvent, void, undefined> {
  // Capture the execution role before any asynchronous skill/model setup. A
  // stateless caller may not provide an overrides object, but prompt, skills,
  // product tools and security guards still have to share one role snapshot.
  const executionRoleName = resolveExecutionRoleName(overrides)
  // 这一轮从什么时候开始：团队话题收尾时据此判断"这一轮有没有产出过东西"（见 team-acceptance.ts）
  const chatStartedAt = Date.now()
  overrides = overrides
    ? { ...overrides, roleName: executionRoleName }
    : { systemPrompt: '', roleName: executionRoleName }

  const eventQueue = new AsyncQueue<AgentEvent>()
  // 每条工具开跑的时刻：产物库对账只看这段时间里改过的 sidecar（见 artifact-reconcile.ts）
  let toolStartedAt = 0
  const adapter = new PiEventAdapter()
  const lifecycleController = new AbortController()
  const lifecycleSignal = lifecycleController.signal
  const forwardExternalAbort = (): void => lifecycleController.abort(signal?.reason)
  if (signal?.aborted) forwardExternalAbort()
  else signal?.addEventListener('abort', forwardExternalAbort, { once: true })
  const usage: UsageState = { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const conversationShort = overrides?.conversationId?.slice(0, 8) || '-'
  const workspace = resolveOpenPipalWorkingDirectory(overrides)
  const resolvedModel = resolveConversationModelConfig(overrides?.modelPresetId)
  if (resolvedModel.danglingPresetId) {
    console.warn(`[Model] 会话预设 ${resolvedModel.danglingPresetId} 已不存在，回退全局默认`)
  }
  const modelConfig = resolvedModel.config
  const model = buildModelFromConfig(modelConfig)
  const modelContextWindow = Number((model as any).contextWindow)
  const historyModelConfig: ModelConfig = !modelConfig.contextWindow
    && Number.isFinite(modelContextWindow)
    && modelContextWindow > 0
    ? { ...modelConfig, contextWindow: modelContextWindow }
    : modelConfig
  // 预算要等系统提示词和工具都装配完才算得准——见下方 promptOverheadTokens
  const preparedPrompt = prepareOpenPipalSystemPrompt(source, overrides, {
    stablePrefix: true,
    modelConfig
  })
  const skillCatalog = await loadPiCoreSkillCatalog(preparedPrompt.skillContext)
  // 提示词里要列已安装的命令行工具（render 时取）：名单没探测完就在这里等后台那次探测——
  // 异步、不堵主线程；不等的话 render 会现做同步探测，把窗口冻住两秒。排在角色钉住之后、render 之前。
  await warmCliCache()
  let systemPrompt = preparedPrompt.render(skillCatalog.promptSection)
  const modelSupportsThinking = modelConfig.supportsThinking ?? !!(model as any).reasoning
  const userWantsThinking = overrides?.thinkingEnabled !== false
  const selectedLevel = overrides?.thinkingLevel && supportsEffortDial(modelConfig)
    ? overrides.thinkingLevel
    : 'low'
  // "关"不一定关得掉：思考关不掉的模型（GLM-5.3、grok-4 系）要落到最低档，
  // 否则要么发出被服务端拒的 disabled，要么什么都不发、被按默认档（GLM-5.3 是 max）猛想。
  const thinkingLevel = modelSupportsThinking && userWantsThinking
    ? selectedLevel
    : resolveThinkingOffLevel(model)
  // 云电脑开着：先把这条对话的云电脑开好（或叫醒），AI 的命令和文件落在上面；开不起来就让这一轮报错，
  // 不悄悄退回本机。关着（或从没开过）这里一行都不走，工具与原来完全一样。
  const cloud = overrides?.cloudComputer === true && overrides.conversationId
    ? await openCloudExecutionTools({
      conversationId: overrides.conversationId,
      teamId: overrides.teamId,
      workingDir: workspace.workingDir
    })
    : undefined
  const cloudScope = cloud ? { cloudComputer: { staysLocal: cloud.staysLocal } } : {}
  // 自动审核员（opt-in，见 action-reviewer.ts）：用这条会话自己的模型；只给它用户原话，
  // runtime-context 快照与任务触发是系统拼的、里面有屏幕和环境内容，不算"用户说过的话"
  const actionReview = isActionReviewEnabled()
    ? createActionReviewer({
      conversationId: overrides?.conversationId,
      workingDir: workspace.workingDir,
      userMessages: () => history
        .filter((message) => message.role === 'user' && message.messageKind !== 'runtime-context' && message.messageKind !== 'task-trigger')
        .map((message) => (typeof message.content === 'string' ? message.content : '')),
      notes: readActionReviewNotes,
      complete: async ({ systemPrompt, prompt, signal: reviewSignal }) => {
        const { simpleComplete } = await import('../simple-completion')
        return simpleComplete({ systemPrompt, prompt, maxTokens: 300, signal: reviewSignal, modelConfig })
      }
    })
    : undefined
  const builtTools = buildPiCoreAgentTools({
    source,
    overrides,
    workingDir: workspace.workingDir,
    disabledTools: workspace.disabledTools,
    mcpServers: workspace.mcpServers,
    execution: cloud?.bundle
  })
  // 用户规则（插件 hooks/）：工具装配完才装——规则借的就是这一轮的工具；
  // 在预算估算之前跑 before_agent_start，改过的提示词按改过的算预算。
  // 范围贯穿本轮：装规则、指纹基线、shell 探针看的都是同一批文件（插件 + 正在跑的那个 Agent）
  const hookScope: HookScope = {
    workspaceId: workspace.workspaceId,
    ...(overrides?.teamId ? { teamId: overrides.teamId, ...(overrides.channel ? { channel: overrides.channel } : {}) } : {})
  }
  const { chain: hookChain, report: hookReport, agentScanError: hookScanError } = await resolveHookChain({
    conversationId: overrides?.conversationId,
    workingDir: workspace.workingDir,
    roleName: executionRoleName,
    workspaceId: workspace.workspaceId,
    agentId: overrides?.agentId,
    source,
    signal: lifecycleSignal
  }, conversationShort, createHookToolCaller({
    tools: builtTools.tools,
    // 与 createBundle 里的 PiCoreToolAuthorizer 同一份授权选项：规则能做的 = 助手能做的
    authorization: {
      conversationId: overrides?.conversationId,
      onConfirmation: permissionHandler,
      scope: { workspaceId: workspace.workspaceId, workingDir: workspace.workingDir, teamId: overrides?.teamId, ...cloudScope },
      tier: overrides?.permissionTier,
      review: actionReview,
      onReviewBlock: (info) => eventQueue.push({ type: 'review_notice', ...info })
    },
    onCall: (log) => console.log(
      `[Hooks] conv=${conversationShort} 规则调工具 ${log.toolName}`
      + (log.blocked ? ` 被拒：${log.blocked}` : log.error ? ` 出错：${log.error}` : '')
      + `（${log.ms}ms）`
    )
  }), hookScope)
  // 本轮的规则文件指纹基线：探针只对它报变化。shell 命令开跑前还会再刷一次（见 onToolStart），
  // 所以别的会话/插件页在命令开跑之前动的文件不会被算成"这轮刚定的"
  const hookBaseline = snapshotHookSignatures(hookScope)
  // 规则清单进系统提示：模型看不到胶囊，问它"定没定"只能猜（真机实撞：后台没写成，它答"已完成"）。
  // 没有规则就是空串，零注入；放在 before_agent_start 之前，规则自己追加的提示排在清单后面
  const hookStatus = formatHookStatusForPrompt(hookReport, listPendingRuleDescriptions(overrides?.conversationId), hookScanError)
  if (hookStatus) systemPrompt = `${systemPrompt}\n\n${hookStatus}`
  if (hookChain && hasHandlers(hookChain, 'before_agent_start')) {
    systemPrompt = await runBeforeAgentStartHooks(hookChain, {
      type: 'before_agent_start',
      prompt: lastUserPromptText(history),
      systemPrompt
    })
  }
  // 项目主对话：记下主人最近的原话，开任务时由代码存进任务记录（给验收帮手）。普通对话走不到
  if (overrides?.teamId && overrides.conversationId) (await import('../team-threads')).noteOwnerWords(overrides.conversationId, history)
  // 用量卡分区：组装期估算一次，与 legacy 共用同一份分桶策略（context-usage-stats.ts）
  const segmentEstimate = buildSegmentBaseline({
    systemPrompt,
    skillSection: skillCatalog.promptSection,
    tools: builtTools.tools
  })
  let recordStreamBoundary: (phase: StreamBoundaryPhase, attempt: number) => void = () => {}
  let recordStreamRetry: (info: StreamRetryInfo) => void = () => {}
  const models = createOpenPipalPiCoreModels(model, modelConfig, {
    onStreamBoundary: (phase, attempt) => recordStreamBoundary(phase, attempt),
    onStreamRetry: (info) => recordStreamRetry(info)
  })
  const stableTransform = createStableContextTransform()
  // 本轮真实的提示词开销（含技能段的系统提示 + 内置/MCP 工具 schema）。与 legacy 同口径。
  const promptOverheadTokens = segmentEstimate.systemPromptTokens
    + segmentEstimate.builtinToolTokens
    + segmentEstimate.mcpToolTokens
  const { contextWindow, budget } = getContextBudget(historyModelConfig, promptOverheadTokens)
  const { contextWindow: usageContextWindow, budget: usageBudget } = { contextWindow, budget }

  let historyForModel = history
  try {
    historyForModel = await compactHistoryForModel(
      history,
      overrides?.conversationId,
      historyModelConfig,
      { signal: lifecycleSignal, promptOverheadTokens }
    )
  } catch (error) {
    if (!lifecycleSignal.aborted) {
      console.warn('[Compactor] pi-core 压缩流程异常，回退全量历史:', safeErrorMessage(error))
    }
  }
  // Match legacy timing: snapshot volatile facts only after pre-compaction has
  // settled, then reuse the same snapshot for any transient Agent rebuild.
  const runtimeContext = buildOpenPipalRuntimeContext(overrides?.conversationId, {
    cloudComputer: overrides?.cloudComputer,
    status: cloud?.status
  })
  let historyCompacted = historyForModel.length < history.length
  let trailMeasure = measureToolTrail(historyForModel)
  let activeBundle: AgentBundle | undefined
  let turnActive = false
  let interruptedByQuestion = false
  let eventMappingFailed = false
  let hasToolActivity = false
  let watchdogTriggered = false
  // 每轮收工事件（agent_end）的素材：这一轮调过的工具、最后的回复、有没有出错。runPrompt 开跑才算这一轮开始
  let roundStarted = false
  let runHadModelError = false
  let lastAssistantReply = ''
  const runToolCalls: HookToolCallRecord[] = []
  const inflightToolCalls = new Map<string, HookToolCallRecord>()
  let currentWatchdog: ReturnType<typeof createStallWatchdog> | undefined
  let lastSystemHash = ''
  let lastToolsHash = ''
  let abortTask: Promise<void> | undefined
  let activeTurnObservation: ActiveTurnObservation | undefined
  let nextTurnObservation = 0
  const observeTurn = (
    phase: RuntimeTurnPhase,
    outcome?: 'completed' | 'provider_error' | 'agent_aborted' | 'external_abort' | 'watchdog' | 'event_mapping_failed' | 'lifecycle_abort' | 'failed_before_assistant',
    streamAttempt?: number
  ): void => {
    const observation = activeTurnObservation
    if (!observation) return
    const record = {
      kind: 'runtime_turn' as const,
      runtime: 'pi-core' as const,
      conv: conversationShort,
      model: modelConfig.model,
      source,
      sequence: observation.sequence,
      phase,
      elapsedMs: Math.max(0, Date.now() - observation.startedAt),
      firstModelEvent: observation.firstModelEvent,
      ...(streamAttempt === undefined ? {} : { streamAttempt }),
      ...(outcome ? { outcome } : {})
    }
    appendUsageRecord(record)
    console.log(`[RuntimeTurn] ${JSON.stringify(record)}`)
  }
  recordStreamBoundary = (phase, attempt) => observeTurn(phase, undefined, attempt)
  recordStreamRetry = (info) => {
    console.warn(`[AgentRuntime] 上游断流，第 ${info.attempt}/${info.maxRetries} 次重连（${info.delayMs}ms 后）：${info.reason}`)
    observeTurn('stream_retry')
    // 重连是整轮重发：适配器必须回到"这条 assistant 消息还没开始"的状态，
    // 否则第二次尝试的 thinking/tool 会被当成第一次的续写。
    adapter.reset()
    // 退避期间没有模型事件，看门狗照常走；重连本身就是活着的证据，给它续一次命。
    currentWatchdog?.arm()
    eventQueue.push({ type: 'stream_retry', attempt: info.attempt, maxRetries: info.maxRetries })
  }
  const markFirstModelEvent = (): void => {
    if (!activeTurnObservation || activeTurnObservation.firstModelEvent) return
    activeTurnObservation.firstModelEvent = true
    observeTurn('first_model_event')
  }
  const runningHandleController = createStableRunningHandle(
    () => activeBundle?.agent,
    () => turnActive
  )
  const closeRunningHandleForAbort = (): void => {
    runningHandleController.close('OpenPipal Agent run was aborted or its event consumer closed')
  }
  lifecycleSignal.addEventListener('abort', closeRunningHandleForAbort, { once: true })
  if (lifecycleSignal.aborted) closeRunningHandleForAbort()

  const requestAbort = (): Promise<void> => {
    if (abortTask) return abortTask
    const agent = activeBundle?.agent
    if (!agent) return Promise.resolve()
    abortTask = Promise.resolve()
      .then(() => {
        agent.clearAllQueues()
        agent.abort()
        return agent.waitForIdle()
      })
      .catch((error) => {
        if (!lifecycleSignal.aborted) console.warn('[AgentRuntime] pi-core abort cleanup:', safeErrorMessage(error))
      })
      .finally(() => { abortTask = undefined })
    return abortTask!
  }

  const abortAgentForExternalSignal = (): void => {
    observeTurn('external_abort')
    void requestAbort()
  }
  signal?.addEventListener('abort', abortAgentForExternalSignal, { once: true })

  const createBundle = async (messages: AgentMessage[]): Promise<AgentBundle> => {
    const current = messages[messages.length - 1]
    const prompt = splitUserMessage(current)
    const prefix = prompt ? messages.slice(0, -1) : messages
    const authorizer = new PiCoreToolAuthorizer({
      conversationId: overrides?.conversationId,
      onConfirmation: permissionHandler,
      scope: { workspaceId: workspace.workspaceId, workingDir: workspace.workingDir, teamId: overrides?.teamId, ...cloudScope },
      tier: overrides?.permissionTier,
      review: actionReview,
      onReviewBlock: (info) => eventQueue.push({ type: 'review_notice', ...info })
    })
    const cleanups: Array<() => void> = []

    const streamFn = withSessionStreamOptions(
      (activeModel, context, options) => models.streamSimple(
        activeModel,
        context,
        {
          ...options,
          cacheRetention: options?.cacheRetention ?? resolveCacheRetentionForModel(activeModel)
        }
      ),
      modelConfig
    )

    const agent = new Agent({
      initialState: {
        systemPrompt,
        model,
        thinkingLevel,
        tools: builtTools.tools,
        messages: prefix
      },
      sessionId: overrides?.conversationId,
      // Match the legacy Runtime's request boundary: the conversation key is
      // explicit for this exact request rather than relying solely on a
      // provider-level credential resolver. This keeps concurrent presets
      // isolated and avoids provider adapters that ignore deferred auth.
      streamFn,
      transformContext: async (contextMessages) => {
        try {
          return await stableTransform(contextMessages)
        } catch (error) {
          console.warn('[AgentRuntime] pi-core context transform failed; using original context:', safeErrorMessage(error))
          return contextMessages
        }
      },
      onPayload: (payload) => {
        try {
          const observedPayload = payload as any
          const payloadMessages: any[] = observedPayload?.messages || observedPayload?.input || []
          const system = payloadMessages.find?.((message: any) => message?.role === 'system')
          const systemText = typeof system?.content === 'string'
            ? system.content
            : JSON.stringify(system?.content ?? '')
          lastSystemHash = createHash('sha256').update(systemText).digest('hex').slice(0, 12)
          lastToolsHash = createHash('sha256').update(JSON.stringify(observedPayload?.tools || [])).digest('hex').slice(0, 12)
          console.log(`[Payload] runtime=pi-core conv=${conversationShort} sys=${lastSystemHash} sysLen=${systemText.length} msgs=${payloadMessages.length} tools=${lastToolsHash}`)
        } catch (error) {
          console.warn('[Payload] pi-core 观测失败:', safeErrorMessage(error))
        }
        const adapted = adaptModelRequestPayload(
          payload,
          modelConfig,
          thinkingLevel === 'off' ? undefined : { reasoningEffort: thinkingLevel }
        )
        // 思考档位对账：这一轮定的档位 + 请求体里实际带出去的字段（会话没指定时档位是 low）
        console.log(`[Thinking] runtime=pi-core conv=${conversationShort} 档位=${thinkingLevel} 请求体: ${describeRequestThinking(adapted)}`)
        return adapted
      },
      // 顺序：问答中断 → 用户规则 → 宿主安全员审最终参数（见 pi-core-tool-adapter.ts）
      beforeToolCall: composePiCoreBeforeToolCall({
        authorizer,
        hookChain,
        isInterrupted: () => interruptedByQuestion,
        // shell 命令开跑前把规则文件指纹刷到"此刻"：跑完的探针只报这条命令期间出现的变化，
        // 别的会话、插件页在此之前动的文件不会被算到这条会话头上
        onToolStart: (toolName) => {
          toolStartedAt = Date.now()
          if (toolName === 'bash' || toolName === 'powershell') refreshHookSignatures(hookBaseline, hookScope)
        }
      }),
      afterToolCall: composePiCoreAfterToolCall({
        hookChain,
        onInterrupt: () => { interruptedByQuestion = true },
        // 模型刚写完的文件若是规则：加载器当场给结论——对话流一行提醒 + 回给模型一句话；
        // 若直写了本会话的产物文件：产物库对账——面板同步、jsx 重编译，同样回给模型一句事实
        probeWrittenFile: async (toolName, args, toolCallId) => {
          const notes: string[] = []
          let notices: Awaited<ReturnType<typeof probeHookFileWrite>> = []
          if (toolName === 'write' || toolName === 'edit') {
            if (typeof args.path === 'string') {
              notices = await probeHookFileWrite(args.path, workspace.workingDir, undefined, hookBaseline, hookScope)
            }
          } else if (toolName === 'bash' || toolName === 'powershell') {
            if (isRuleWriteActive()) {
              // 后台（set_rule → Evolver）正在写规则：此刻多出来的文件是它的，结论由它自己送；
              // 这里只把基线推到"此刻"，不然下一条 shell 命令还会把它报成本轮建的
              refreshHookSignatures(hookBaseline, hookScope)
            } else {
              // 模型用 shell 建的文件不知道路径，拿本轮基线比一遍：新的、改过的都当场加载
              notices = await probeHookChanges(hookBaseline, undefined, hookScope)
            }
          }
          for (const notice of notices) {
            console.log(`[Hooks] conv=${conversationShort} 规则${notice.status === 'ok' ? '已生效' : '没生效'}：${notice.hookId}${notice.error ? ` — ${notice.error}` : ''}`)
            eventQueue.push({ type: 'hook_notice', notice })
          }
          if (notices.length > 0) notes.push(notices.map(formatHookNoticeForModel).join('\n'))

          if (SIDECAR_WRITE_CHANNELS.has(toolName)) {
            const reconciled = reconcileArtifactSidecarWrites(overrides?.conversationId, toolStartedAt)
            for (const item of reconciled) {
              console.log(`[Artifacts] conv=${conversationShort} 直写对账：${item.artifact.id}${item.recompiled ? '（jsx 已重编译）' : ''}${item.compileError ? ` — 编译失败 ${item.compileError}` : ''}`)
              // 与 edit_artifact 的结果同一条路：渲染端按 artifact 事件刷新面板、落锚点
              eventQueue.push({ type: 'artifact', artifact: item.artifact, toolCallId })
            }
            if (reconciled.length > 0) notes.push(formatReconciledForModel(reconciled))
          }
          return notes.length > 0 ? notes.join('\n') : undefined
        }
      }),
      // An ask_user / questions card ends the run after this turn. Only normal
      // responses: error and aborted turns end the run on their own.
      finishTurn: (turn) => {
        if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') return undefined
        return interruptedByQuestion ? { action: 'end' } : undefined
      },
      toolExecution: 'sequential',
      steeringMode: 'one-at-a-time',
      followUpMode: 'one-at-a-time'
    })

    cleanups.push(agent.subscribe((event) => {
      if (eventMappingFailed) return
      try {
        if (isPiAgentEvent(event)) {
          if (
            event.type === 'message_update'
            || (
              event.type === 'message_end'
              && !lifecycleSignal.aborted
              && !watchdogTriggered
              && (event.message as { role?: unknown } | undefined)?.role === 'assistant'
            )
          ) {
            markFirstModelEvent()
          }
          if (event.type === 'tool_execution_start') {
            hasToolActivity = true
            currentWatchdog?.disarm()
            // 这时的 args 已经是规则改过、安全员审过的那份（对象身份同 Agent 循环执行用的）
            const args = event.args && typeof event.args === 'object' && !Array.isArray(event.args)
              ? (event.args as Record<string, unknown>)
              : {}
            inflightToolCalls.set(event.toolCallId, { toolName: event.toolName, input: args, isError: false })
          }
          else if (event.type === 'tool_execution_end') {
            currentWatchdog?.arm()
            const record = inflightToolCalls.get(event.toolCallId) ?? { toolName: event.toolName, input: {}, isError: false }
            inflightToolCalls.delete(event.toolCallId)
            runToolCalls.push({ ...record, isError: Boolean(event.isError) })
          }
          else if (event.type !== 'tool_execution_update') currentWatchdog?.arm()

          if (event.type === 'message_end') {
            const message = event.message as any
            if (message?.stopReason === 'error') {
              runHadModelError = true
              eventQueue.push({ type: 'error', content: message.errorMessage || 'LLM 返回错误（无内容）' })
            }
            if (message?.role === 'assistant') lastAssistantReply = assistantText(message)
            if (message?.role === 'assistant' && message.usage) {
              usage.calls += 1
              const input = message.usage.input || 0
              const cacheRead = message.usage.cacheRead || 0
              const cacheWrite = message.usage.cacheWrite || 0
              const output = message.usage.output || 0
              const promptTokens = input + cacheRead + cacheWrite
              const hit = promptTokens > 0 ? Math.round((cacheRead / promptTokens) * 100) : 0
              usage.input += input
              usage.cacheRead += cacheRead
              usage.cacheWrite += cacheWrite
              usage.output += output
              recordMeasuredPromptTokens(overrides?.conversationId, modelConfig.model, promptTokens)
              appendUsageRecord({
                kind: 'call', conv: conversationShort, model: modelConfig.model, seq: usage.calls,
                input, cacheRead, cacheWrite, output, prompt: promptTokens, hit,
                trailTok: trailMeasure.tokens, trailMsgs: trailMeasure.count,
                histMsgs: historyForModel.length, compacted: historyCompacted,
                cost: (message.usage as any)?.cost?.total || 0
              })
              const warmContext = usage.calls > 1 || prefix.length > 0
              if (warmContext && promptTokens > 8000 && hit < 50) {
                console.warn(`[CacheMiss] runtime=pi-core conv=${conversationShort} call#${usage.calls} hit=${hit}% cacheWrite=${cacheWrite} input=${input} sys=${lastSystemHash} tools=${lastToolsHash}`)
              }
              eventQueue.push({
                type: 'context_usage',
                promptTokens,
                contextWindow: usageContextWindow,
                budget: usageBudget,
                compacted: historyCompacted,
                usage: { input, cacheRead, cacheWrite },
                segments: buildContextUsageSegments({ promptTokens, ...segmentEstimate })
              })
            }
          }

          for (const openpipalEvent of adapter.adapt(event)) {
            if (openpipalEvent.type === 'ask_user' || openpipalEvent.type === 'questions_v2') {
              interruptedByQuestion = true
            }
            eventQueue.push(openpipalEvent)
          }
        }
      } catch (error) {
        if (eventMappingFailed) return
        eventMappingFailed = true
        const message = safeErrorMessage(error)
        console.error('[AgentRuntime] pi-core event mapping failed:', message)
        eventQueue.push({ type: 'error', content: `Agent 事件适配失败: ${message}` })
        lifecycleController.abort(error)
        void requestAbort()
      }
    }))

    return {
      agent,
      prompt,
      dispose: () => {
        for (const cleanup of cleanups.splice(0).reverse()) cleanup()
      }
    }
  }

  const withRuntimeContext = (prompt: PromptInput): PromptInput =>
    runtimeContext ? { ...prompt, runtimeContext } : prompt

  const runPrompt = async (bundle: AgentBundle, prompt: PromptInput): Promise<AssistantMessage> => {
    // Each Agent.prompt is a distinct OpenPipal phase. Adapter streaming/fallback
    // state must not leak from the prior phase, while tool turns inside this
    // prompt continue to share the same state.
    adapter.reset()
    if (lifecycleSignal.aborted) throw new Error('Agent run aborted')
    roundStarted = true
    const observation: ActiveTurnObservation = {
      sequence: ++nextTurnObservation,
      startedAt: Date.now(),
      firstModelEvent: false
    }
    activeTurnObservation = observation
    observeTurn('started')
    currentWatchdog?.disarm()
    currentWatchdog = createStallWatchdog(MODEL_STALL_TIMEOUT_MS, () => {
      if (watchdogTriggered) return
      watchdogTriggered = true
      observeTurn('watchdog')
      eventQueue.push({
        type: 'error',
        // 语言中立哨兵，渲染层翻译——记录不得随界面语言变化（见 shared/runtime-notice.ts）
        content: formatModelStallNotice(MODEL_STALL_TIMEOUT_MS / 1000)
      })
      void requestAbort()
    })
    currentWatchdog.arm()
    const messageStart = bundle.agent.state.messages.length
    turnActive = true
    const task = prompt.runtimeContext
      ? bundle.agent.prompt(buildRuntimeContextPrompt(prompt.text, prompt.images, prompt.runtimeContext))
      : bundle.agent.prompt(prompt.text, prompt.images)
    let reply: AssistantMessage | undefined
    try {
      await runningHandleController.flushPendingToAgent(bundle.agent)
      await task
      // Agent drains normal steer/follow-up queues itself. A message accepted
      // in the final polling tail can remain queued after prompt() settles;
      // continue it here exactly once before the OpenPipal handle goes idle.
      turnActive = false
      while (
        bundle.agent.hasQueuedMessages()
        && !lifecycleSignal.aborted
        && !watchdogTriggered
        && !interruptedByQuestion
      ) {
        turnActive = true
        await bundle.agent.continue()
        turnActive = false
      }
      reply = findLastAssistantMessage(bundle.agent.state.messages, messageStart)
      if (!reply) throw new Error('Pi Agent settled without an assistant message')
      return reply
    } finally {
      turnActive = false
      currentWatchdog.disarm()
      const outcome = watchdogTriggered
        ? 'watchdog'
        : eventMappingFailed
          ? 'event_mapping_failed'
          : signal?.aborted
            ? 'external_abort'
            : lifecycleSignal.aborted
              ? 'lifecycle_abort'
              : reply?.stopReason === 'error'
                ? 'provider_error'
                : reply?.stopReason === 'aborted'
                  ? 'agent_aborted'
                  : reply
                    ? 'completed'
                    : 'failed_before_assistant'
      observeTurn('settled', outcome)
      if (activeTurnObservation === observation) activeTurnObservation = undefined
    }
  }

  const retryEmptyCompletion = async (
    bundle: AgentBundle
  ): Promise<{ bundle: AgentBundle; reply: AssistantMessage; stillEmpty: boolean }> => {
    // Rebuild from the flat execution context instead of truncating back to the
    // original user. Truncation would also discard
    // any successful toolCall/toolResult pairs produced before the empty final
    // assistant message.
    const beforeRetry = [...bundle.agent.state.messages]
    for (let index = beforeRetry.length - 1; index >= 0; index--) {
      if (beforeRetry[index].role === 'assistant' && isEmptySuccessfulAssistantMessage(beforeRetry[index])) {
        beforeRetry.splice(index, 1)
        break
      }
    }
    bundle.dispose()
    adapter.reset()
    const retryMessage = {
      role: 'user',
      content: [{ type: 'text', text: EMPTY_COMPLETION_RETRY_PROMPT }],
      timestamp: Date.now()
    } as AgentMessage
    const retryBundle = await createBundle([...beforeRetry, retryMessage])
    activeBundle = retryBundle
    if (!retryBundle.prompt) throw new Error('pi-core empty-completion retry lost its prompt')
    const retry = await runPrompt(retryBundle, retryBundle.prompt)
    const stillEmpty = isEmptySuccessfulAssistantMessage(retry)
    if (stillEmpty || retry.stopReason === 'error' || retry.stopReason === 'aborted') {
      return { bundle: retryBundle, reply: retry, stillEmpty }
    }

    // The retry itself may execute tools. Preserve its complete tool trail, but
    // remove the internal user scaffold before subsequent goal/queue turns.
    const cleanMessages = [...retryBundle.agent.state.messages]
    for (let index = cleanMessages.length - 1; index >= 0; index--) {
      const message = cleanMessages[index]
      if (message.role === 'user' && contentText(message.content, '').includes(EMPTY_COMPLETION_RETRY_PROMPT)) {
        cleanMessages.splice(index, 1)
        break
      }
    }
    retryBundle.dispose()
    const cleanBundle = await createBundle(cleanMessages)
    activeBundle = cleanBundle
    return { bundle: cleanBundle, reply: retry, stillEmpty: false }
  }

  // 空完成的指纹一行落进 main.log：stopReason=length + 输出个位数 = max_tokens 被夹到贴地
  //（pi-ai 按 model.contextWindow − 估算载荷 − 4096 夹），先对比 modelWindow 与 configWindow 是否一致，
  // 再怀疑服务商（见 docs/claude/debugging-discipline.md "模型连续两次结束无正文"一节）。
  const logEmptyCompletion = (stage: string, message: AssistantMessage): void => {
    const u = message.usage
    const prompt = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0)
    const blocks = Array.isArray(message.content) ? message.content.map((b) => b.type).join(',') : typeof message.content
    console.warn(
      `[Pi] ${stage}空完成 conv=${conversationShort} stopReason=${message.stopReason} output=${u?.output ?? '?'} prompt=${prompt} `
      + `blocks=${blocks || 'none'} modelWindow=${(model as any).contextWindow} configWindow=${usageContextWindow}`
    )
  }

  const reportEmptyFailure = (overflow: boolean): void => {
    eventQueue.push({
      type: 'error',
      content: overflow
        ? '会话上下文已达模型窗口上限，当前续跑无法安全压缩并重放。建议开个新会话继续，或切换到上下文窗口更大的模型。'
        : '模型连续两次结束，但都没有返回正文或工具调用。这通常是服务商的流式响应不完整，请重试或降低思考强度。'
    })
  }

  const runContinuation = async (
    bundle: AgentBundle,
    prompt: PromptInput
  ): Promise<{ bundle: AgentBundle; reply: AssistantMessage; ok: boolean }> => {
    let reply = await runPrompt(bundle, prompt)
    if (lifecycleSignal.aborted || watchdogTriggered || reply.stopReason === 'error' || reply.stopReason === 'aborted') {
      return { bundle, reply, ok: false }
    }
    if (!isEmptySuccessfulAssistantMessage(reply)) return { bundle, reply, ok: true }
    logEmptyCompletion('首次', reply)

    // The OpenPipal compactor operates on the durable transcript. Once this
    // in-memory execution has already advanced, replaying only the old durable
    // history could repeat side effects. Fail explicitly on later overflow;
    // non-overflow empty completions can be retried without replaying work.
    if (isContextOverflowCompletion(reply, usageContextWindow)) {
      reportEmptyFailure(true)
      return { bundle, reply, ok: false }
    }
    const retry = await retryEmptyCompletion(bundle)
    bundle = retry.bundle
    reply = retry.reply
    if (retry.stillEmpty) {
      logEmptyCompletion('续跑后仍', reply)
      reportEmptyFailure(false)
    }
    const ok = !retry.stillEmpty
      && !lifecycleSignal.aborted
      && !watchdogTriggered
      && reply.stopReason !== 'error'
      && reply.stopReason !== 'aborted'
    return { bundle, reply, ok }
  }

  const closeAndDrainAcceptedInputs = async (): Promise<void> => {
    // close() is synchronous: no new caller can slip between the final queue
    // observation and runTask settlement. Deliveries accepted while the
    // Harness was active settle first; only tail-window fallbacks remain here.
    runningHandleController.close('OpenPipal Agent run has settled')
    await runningHandleController.settleDeliveries()
    if (lifecycleSignal.aborted || watchdogTriggered || interruptedByQuestion) return

    let bundle = activeBundle
    if (!bundle) return
    while (!lifecycleSignal.aborted && !watchdogTriggered && !interruptedByQuestion) {
      const queued = runningHandleController.shiftPending()
      if (!queued) break
      const input = runtimeInputToPrompt(queued.input)
      const continuation = await runContinuation(bundle, input)
      bundle = continuation.bundle
      if (!continuation.ok) break
    }
  }

  /**
   * 每轮收工事件：这一轮（含追加的续跑）全部结束之后、事件流关闭之前跑，规则借的工具这时还在。
   * 被停止 / 出错也跑（规则要收尾记账），outcome 说清楚是哪种；模型问用户问题而停下的算正常收工。
   */
  const settleAgentEndHooks = async (): Promise<void> => {
    if (!roundStarted || !hookChain || !hasHandlers(hookChain, 'agent_end')) return
    const outcome: AgentEndHookEvent['outcome'] = watchdogTriggered || signal?.aborted || (lifecycleSignal.aborted && !interruptedByQuestion)
      ? 'aborted'
      : runHadModelError ? 'error' : 'completed'
    await runAgentEndHooks(hookChain, {
      type: 'agent_end',
      prompt: lastUserPromptText(history),
      reply: lastAssistantReply,
      outcome,
      toolCalls: runToolCalls
    })
  }

  const runTask = (async (): Promise<void> => {
    try {
      let bundle = await createBundle(convertHistoryToPiMessages(historyForModel, overrides?.conversationId))
      activeBundle = bundle
      // 这一轮的消息从哪个下标起（之前是历史）：团队验收卡关据此只把这一轮的交接结果足量交给判定器。
      // 空完成重试换 bundle 时历史前缀原样保留，只有溢出压缩换了历史才要重记
      let turnStartIndex = bundle.agent.state.messages.length

      // 快照原文广播一次：渲染层据此落盘隐藏 runtime-context 消息，下轮回放字节一致
      if (runtimeContext) eventQueue.push({ type: 'runtime_context', text: runtimeContext })

      // Legacy parity: expose the stable handle after construction even when the
      // supplied history has no executable final user message.
      onAgentReady?.(runningHandleController.handle)
      if (!bundle.prompt) return
      if (lifecycleSignal.aborted) {
        await requestAbort()
        return
      }

      let reply = await runPrompt(bundle, withRuntimeContext(bundle.prompt))
      if (lifecycleSignal.aborted || watchdogTriggered) return
      if (isEmptySuccessfulAssistantMessage(reply) && !lifecycleSignal.aborted) {
        if (isContextOverflowCompletion(reply, usageContextWindow)) {
          if (hasToolActivity) {
            eventQueue.push({
              type: 'error',
              content: '会话上下文已达模型窗口上限，但本轮已经调用过工具。为避免自动重放造成重复写入或重复操作，系统没有重试；请开个新会话继续，或切换到上下文窗口更大的模型。'
            })
            return
          }
          let compacted: ChatMessage[] | undefined
          try {
            compacted = await compactHistoryForModel(
              history,
              overrides?.conversationId,
              historyModelConfig,
              { force: true, signal: lifecycleSignal, promptOverheadTokens }
            )
          } catch (error) {
            console.warn('[Compactor] pi-core overflow recovery failed:', safeErrorMessage(error))
          }
          if (!compacted || compacted === history) {
            eventQueue.push({
              type: 'error',
              content: '会话上下文已达模型窗口上限，且当前历史已无可压缩空间。建议开个新会话继续，或切换到上下文窗口更大的模型。'
            })
            return
          }
          bundle.dispose()
          adapter.reset()
          historyForModel = compacted
          historyCompacted = true
          trailMeasure = measureToolTrail(compacted)
          bundle = await createBundle(convertHistoryToPiMessages(compacted, overrides?.conversationId))
          activeBundle = bundle
          turnStartIndex = bundle.agent.state.messages.length
          if (!bundle.prompt) return
          reply = await runPrompt(bundle, withRuntimeContext(bundle.prompt))
          if (isEmptySuccessfulAssistantMessage(reply)) {
            eventQueue.push({
              type: 'error',
              content: '会话上下文已达模型窗口上限，自动压缩后仍无法继续。建议开个新会话继续这项工作，或切换到上下文窗口更大的模型。'
            })
            return
          }
        } else {
          const retry = await retryEmptyCompletion(bundle)
          bundle = retry.bundle
          reply = retry.reply
          if (retry.stillEmpty) {
            eventQueue.push({
              type: 'error',
              content: '模型连续两次结束，但都没有返回正文或工具调用。这通常是服务商的流式响应不完整，请重试或降低思考强度。'
            })
            return
          }
        }
      }

      if (reply.stopReason === 'error' || reply.stopReason === 'aborted' || watchdogTriggered) return

      const userGoal: ConversationGoal | undefined = overrides?.goal ? { ...overrides.goal } : undefined
      // 项目对话的交付卡关：主人没设 /goal（或已结束）时，这一轮自己动过文件、出了成品，就拿主人的原话（和可选的完成标准）当这一轮的目标。
      // 只活在这一轮里：不发 goal_update（不进 /goal 的界面、不落盘）。主对话、任务、老话题都过；主对话直接改主人仓库里的代码不触发
      // （只有任务的副本能比出"这一轮改过代码"，主对话那边和编码助手一样不卡），见 team-acceptance.ts
      const teamTopic = userGoal?.status !== 'active' && overrides?.teamId ? await teamTopicOf(overrides.conversationId, overrides.teamId) : undefined
      const codeChanged = teamTopic?.repo && overrides?.teamId
        ? await (await import('../team-repo')).taskRepoChanged(overrides.teamId, teamTopic.repo, chatStartedAt)
        : undefined
      const acceptanceGoal = teamTopic && overrides?.teamId
        ? teamAcceptanceGoal(overrides.teamId, {
            startedAt: chatStartedAt, toolCalls: runToolCalls, topicStartedAt: teamTopic.startedAt,
            folder: teamTopic.folder, taskFolders: teamTopic.taskFolders, codeChanged, ownerWords: teamTopic.ownerWords
          })
        : undefined
      const goal: ConversationGoal | undefined = acceptanceGoal ?? userGoal
      const pushGoalUpdate = (): void => { if (goal && !acceptanceGoal) eventQueue.push({ type: 'goal_update', goal: { ...goal } }) }
      while (!lifecycleSignal.aborted && !interruptedByQuestion && !watchdogTriggered) {
        await runningHandleController.settleDeliveries()
        const first = runningHandleController.shiftPending()
        if (first) {
          const input = runtimeInputToPrompt(first.input)
          const continuation = await runContinuation(bundle, input)
          bundle = continuation.bundle
          if (!continuation.ok) break
          continue
        }
        if (!goal || goal.status !== 'active') break
        if (goal.turnsUsed >= goal.maxTurns) {
          goal.status = 'exceeded'
          goal.endedAt = Date.now()
          pushGoalUpdate()
          break
        }

        // 这一段的话到此为止，先落成一条：①检查要花一次模型往返，这几秒界面上写的是「检查目标有没有达成…」，
        //   而不是一段说完了的话上面挂着还在走的秒数；②没达成接着做时，下一段的第一句不会粘在它后面
        //   （「报告写好了。还差网页版，现在补上。」成了一句话）
        eventQueue.push({ type: 'text_flush' })
        let checkResult
        let judgeReply: AssistantMessage | undefined
        const judgeStartedAt = Date.now()
        try {
          checkResult = await checkGoal({
            goal,
            recentMessages: extractRecentForCheck(bundle.agent.state.messages, acceptanceGoal ? turnStartIndex : undefined),
            llm: createAgentGoalChecker(models, model, modelConfig, (reply) => { judgeReply = reply }),
            signal: lifecycleSignal
          })
        } catch (error) {
          console.error('[Goal] pi-core checker 异常:', safeErrorMessage(error))
          checkResult = { ok: true, reason: 'checker exception', fallback: true }
        }
        // 判定器每调一次记一行：和对话调用同记成 call 行（今日用量、评测花费都算得上），附上结论、理由和用时
        const judgeUsage = (judgeReply as AssistantMessage | undefined)?.usage
        const judgePrompt = (judgeUsage?.input || 0) + (judgeUsage?.cacheRead || 0) + (judgeUsage?.cacheWrite || 0)
        appendUsageRecord({
          kind: 'call', purpose: 'judge', gate: acceptanceGoal ? 'acceptance' : 'goal', conv: conversationShort, model: modelConfig.model,
          input: judgeUsage?.input || 0, cacheRead: judgeUsage?.cacheRead || 0, cacheWrite: judgeUsage?.cacheWrite || 0, output: judgeUsage?.output || 0,
          prompt: judgePrompt, hit: judgePrompt > 0 ? Math.round(((judgeUsage?.cacheRead || 0) / judgePrompt) * 100) : 0,
          cost: judgeUsage?.cost?.total || 0,
          verdict: checkResult.fallback ? 'fallback' : checkResult.ok ? 'ok' : 'blocked',
          reason: checkResult.reason,
          durationMs: Date.now() - judgeStartedAt
        })
        goal.lastCheck = {
          ok: checkResult.ok,
          reason: checkResult.reason,
          fallback: checkResult.fallback,
          timestamp: Date.now()
        }
        if (checkResult.ok) {
          goal.status = 'done'
          goal.endedAt = Date.now()
          pushGoalUpdate()
          break
        }
        goal.turnsUsed += 1
        pushGoalUpdate()
        const continuation = await runContinuation(bundle, { text: acceptanceGoal ? buildAcceptanceHint(goal, checkResult) : buildContinuationHint(goal, checkResult) })
        bundle = continuation.bundle
        if (!continuation.ok) break
      }
    } finally {
      try {
        await closeAndDrainAcceptedInputs()
      } finally {
        await settleAgentEndHooks()
      }
    }
  })()
    .catch((error) => {
      if (!lifecycleSignal.aborted && !watchdogTriggered) {
        console.error('[AgentRuntime] pi-core run failed:', error)
        eventQueue.push({ type: 'error', content: safeErrorMessage(error) || 'Agent 执行失败' })
      }
    })
    .finally(() => eventQueue.done())

  try {
    for await (const event of eventQueue) {
      yield event
      if (event.type === 'ask_user' || event.type === 'questions_v2') {
        await requestAbort()
        break
      }
    }
    await runTask
  } finally {
    lifecycleController.abort(new Error('Agent Runtime consumer closed'))
    lifecycleSignal.removeEventListener('abort', closeRunningHandleForAbort)
    signal?.removeEventListener('abort', forwardExternalAbort)
    signal?.removeEventListener('abort', abortAgentForExternalSignal)
    currentWatchdog?.disarm()
    await requestAbort()
    await runTask
    await requestAbort()
    await activeBundle?.agent.waitForIdle().catch(() => undefined)
    activeBundle?.dispose()
    await builtTools.dispose()
    adapter.reset()
    eventQueue.done()
    const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite
    const hit = promptTokens > 0 ? Math.round((usage.cacheRead / promptTokens) * 100) : 0
    console.log(`[Usage:turn] runtime=pi-core conv=${conversationShort} calls=${usage.calls} input=${usage.input} cacheRead=${usage.cacheRead} hit=${hit}%`)
    if (usage.calls > 0) {
      appendUsageRecord({
        kind: 'turn', conv: conversationShort, model: modelConfig.model, calls: usage.calls,
        input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
        output: usage.output, hit
      })
    }
  }
}

export async function testThinkingSupport(testConfig: ModelConfig): Promise<{
  detected: boolean
  error?: string
}> {
  let agent: Agent | undefined
  let unsubscribe: (() => void) | undefined
  let detected = false
  let timedOut = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const configuredModel = buildModelFromConfig(testConfig)
    const model = { ...configuredModel, reasoning: true } as Model<any>
    const models = createOpenPipalPiCoreModels(model, testConfig)
    agent = new Agent({
      initialState: {
        model,
        systemPrompt: '请简短回答，并在支持时使用思考能力。',
        thinkingLevel: 'low',
        tools: [],
        messages: []
      },
      streamFn: (activeModel, context, options) => models.streamSimple(
        activeModel,
        context,
        {
          ...options,
          cacheRetention: options?.cacheRetention ?? resolveCacheRetentionForModel(activeModel)
        }
      )
    })
    unsubscribe = agent.subscribe((event) => {
      if (event.type === 'message_update') {
        const update = event.assistantMessageEvent as any
        if (update?.type === 'thinking_start' || update?.type === 'thinking_delta') detected = true
      }
      if (event.type === 'message_end') {
        const message = event.message as any
        if (Array.isArray(message?.content)) {
          detected ||= message.content.some((block: any) => block?.type === 'thinking' && block.thinking)
        }
      }
    })
    timeout = setTimeout(() => {
      timedOut = true
      agent?.abort()
    }, 30_000)
    await agent.prompt('请只回答：1+1 等于多少？')
    if (timedOut) {
      return detected
        ? { detected: true }
        : { detected: false, error: '检测超时（30秒未完成）' }
    }
    const result = findLastAssistantMessage(agent.state.messages)
    if (!result) return { detected: false, error: '模型未返回 assistant 消息' }
    if (result.stopReason === 'error') return { detected: false, error: result.errorMessage || '模型返回错误' }
    if (result.stopReason === 'aborted') return { detected: false, error: result.errorMessage || '检测已取消' }
    return { detected }
  } catch (error) {
    return { detected: false, error: safeErrorMessage(error) }
  } finally {
    if (timeout) clearTimeout(timeout)
    agent?.clearAllQueues()
    agent?.abort()
    await agent?.waitForIdle().catch(() => undefined)
    unsubscribe?.()
  }
}
