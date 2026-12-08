import type { ModelConfig } from '../config-manager'
import type { ConversationGoal } from '../goal-checker'
import type { PermissionHandler } from '../pi-security'
import type { AgentEvent } from './events'

export type AgentRuntimeKind = 'legacy' | 'pi-core'
/** remote = 主人经远程访问的对外端口进来的网页（remote-access.ts）：界面和桌面一样、消息由网页自己存，但旁边没有浏览器插件 */
export type ChatSource = 'desktop' | 'extension' | 'acp' | 'scheduler' | 'remote'
export type { AgentEvent } from './events'

export interface RuntimeUserInput {
  text: string
  images?: string[]
}

/**
 * OpenPipal-facing subset of a running Agent.
 *
 * Callers intentionally do not receive the concrete Pi Agent instance. This keeps
 * desktop/HTTP scheduling code stable while the implementation moves from the
 * legacy low-level Agent wrapper to pi-mono's current core/Harness APIs.
 */
export interface RunningAgentHandle {
  steer: (input: RuntimeUserInput) => void | Promise<void>
  followUp: (input: RuntimeUserInput) => void | Promise<void>
}

/** Product-owned inputs that are applied on top of the generic Agent runtime. */
export interface AgentOverrides {
  systemPrompt: string
  /**
   * Conversation-scoped role snapshot for this execution.
   *
   * The process-global role remains a UI default/compatibility surface, but it
   * must not be consulted after an execution has started because another
   * conversation may switch it concurrently.
   */
  roleName?: string
  /**
   * 统一的 Agent 身份（内置名或 Pal id，见 agent-registry）。本次执行的提示词 / 技能 / 工具 / 声明都从它的档案取；
   * roleName / workspaceId 是过渡期的老字段，逐步退场。
   */
  agentId?: string
  tools?: string[]
  workingDir?: string
  conversationId?: string
  /** Workspace Agent ID — enables workspace-scoped skills and resources. */
  workspaceId?: string
  /** 团队话题：这条会话属于哪个团队（teams/<id>/）；建会话时定、之后不可改。有它才叠团队层与团队租户规则 */
  teamId?: string
  /** 团队里的频道（teams/<id>/channels/<name>/）；没有 = 单频道团队 */
  channel?: string
  /** Conversation-scoped structured context injected by OpenPipal. */
  roleBrief?: Record<string, Record<string, any>>
  initialAssets?: Array<{
    category: string
    fileName: string
    path: string
    sourceType: string
    sizeBytes?: number
  }>
  projectName?: string
  thinkingEnabled?: boolean
  thinkingLevel?: 'low' | 'medium' | 'high' | 'max'
  /** 会话级权限档位（编码助手专属）。undefined = 'auto'。 */
  permissionTier?: 'readonly' | 'auto' | 'full'
  modelPresetId?: string
  goal?: ConversationGoal
  /** 云电脑开关，含义见 ConversationConfig.cloudComputer */
  cloudComputer?: boolean
}

/** Stable message contract shared by desktop, HTTP/ACP, scheduler, and Runtime. */
export interface ChatMessage {
  id?: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  /**
   * 消息分类标记（task-trigger 隐式触发 / runtime-context 隐藏快照）。
   * runtime-context：本轮 prompt 附带的易变上下文原文，UI 不渲染，
   * 转换层原样回放——落盘副本与实发字节一致是前缀缓存命中的前提。
   */
  messageKind?: string
  screenshot?: string
  screenshotRef?: string
  images?: string[]
  imagePaths?: string[]
  fileAttachments?: { fileName: string; path?: string; sizeBytes: number }[]
  toolName?: string
  toolCallId?: string
  toolArgs?: string
}

/**
 * The only Agent execution surface application entry points should depend on.
 * The legacy adapter and the future pi-core adapter must implement this contract
 * before either can be selected. Pi's CLI Agent is intentionally outside this
 * boundary.
 */
export interface OpenPipalAgentRuntime {
  readonly kind: AgentRuntimeKind
  agentChat(
    history: ChatMessage[],
    signal?: AbortSignal,
    source?: ChatSource,
    overrides?: AgentOverrides,
    onAgentReady?: (handle: RunningAgentHandle) => void
  ): AsyncGenerator<AgentEvent, void, undefined>
  setPermissionHandler(handler: PermissionHandler): void
  testThinkingSupport(config: ModelConfig): Promise<{ detected: boolean; error?: string }>
}
