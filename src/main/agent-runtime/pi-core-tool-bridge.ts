import type { AgentTool } from '@earendil-works/pi-agent-core'
import { taskRepoSource } from '../team-repo'
import type { ContextTool, ExecutionToolContext } from '../execution-env'
import { buildMcpBridgeTools } from '../pi-mcp-bridge'
import {
  AskUserResolver,
  buildOpenPipalProductTools,
  filterOpenPipalTools
} from '../openpipal-product-tools'
import type { AgentOverrides, ChatSource } from './contracts'
import { buildPiCoreExecutionTools, type PiCoreExecutionToolBundle } from './pi-core-execution-tools'
import {
  bindHarnessToolsContext,
  toSequentialHarnessTool
} from './pi-core-tool-adapter'
import { filterToolsForChatSource } from './source-tool-policy'

export interface PiCoreToolBuildOptions {
  source: ChatSource
  overrides?: AgentOverrides
  workingDir: string
  disabledTools?: string[]
  mcpServers?: string[]
  /** 云电脑开着时由调用方先开好机器、传进来（开机是异步的）；不传 = 本机，与原来一样 */
  execution?: PiCoreExecutionToolBundle
}

export interface PiCoreHarnessToolBundle {
  tools: ContextTool<ExecutionToolContext>[]
  toolContext: ExecutionToolContext
  askUserResolver: AskUserResolver
  dispose(): Promise<void>
}

export interface PiCoreAgentToolBundle extends Omit<PiCoreHarnessToolBundle, 'tools'> {
  tools: AgentTool[]
}

/**
 * Transitional product-tool bridge. Phase 5 replaces the legacy coding tools
 * inside buildPiTools with pi-core's public execution tools; product tools and
 * their OpenPipal result details already use the public AgentTool contract.
 */
export function buildPiCoreHarnessTools(options: PiCoreToolBuildOptions): PiCoreHarnessToolBundle {
  const askUserResolver = new AskUserResolver()
  // 身份与安全员的 scope 同源（pi-core-runtime 的 PiCoreToolAuthorizer 也取这两个字段）：文字检查与 OS 沙箱判的是同一个人
  const execution = options.execution ?? buildPiCoreExecutionTools(options.workingDir, {}, options.overrides?.conversationId, {
    workspaceId: options.overrides?.workspaceId,
    teamId: options.overrides?.teamId,
    ...(options.overrides?.teamId ? { keepOut: taskRepoSource(options.workingDir) } : {})
  })
  const productTools = buildOpenPipalProductTools(options.source, askUserResolver, {
    tools: options.overrides?.tools,
    disabledTools: options.disabledTools,
    roleName: options.overrides?.roleName,
    workingDir: options.workingDir,
    modelPresetId: options.overrides?.modelPresetId,
    workspaceId: options.overrides?.workspaceId,
    conversationId: options.overrides?.conversationId,
    roleBrief: options.overrides?.roleBrief,
    executeCodeBackend: execution.executeCode,
    permissionTier: options.overrides?.permissionTier,
    teamId: options.overrides?.teamId,
    channel: options.overrides?.channel,
    cloudComputer: options.execution !== undefined
  })
  const productAndExecutionTools = filterOpenPipalTools<ContextTool<ExecutionToolContext>>(
    [
      ...productTools.map((tool) => toSequentialHarnessTool<ExecutionToolContext>(tool)),
      ...execution.tools
    ],
    {
      tools: options.overrides?.tools,
      disabledTools: options.disabledTools,
      roleName: options.overrides?.roleName,
      conversationId: options.overrides?.conversationId,
      permissionTier: options.overrides?.permissionTier
    }
  )
  const mcpTools = buildMcpBridgeTools(
    options.mcpServers,
    options.overrides?.conversationId,
    options.source
  )
  return {
    askUserResolver,
    toolContext: execution.toolContext,
    tools: filterToolsForChatSource(options.source, [
      ...productAndExecutionTools,
      ...mcpTools.map((tool) => toSequentialHarnessTool<ExecutionToolContext>(tool))
    ]),
    dispose: execution.dispose
  }
}

/** Build the same product surface as plain Agent tools with a fixed turn context. */
export function buildPiCoreAgentTools(options: PiCoreToolBuildOptions): PiCoreAgentToolBundle {
  const bundle = buildPiCoreHarnessTools(options)
  return {
    ...bundle,
    tools: bindHarnessToolsContext(bundle.tools, bundle.toolContext)
  }
}

export {
  bindHarnessToolContext,
  bindHarnessToolsContext,
  toSequentialHarnessTool
} from './pi-core-tool-adapter'
