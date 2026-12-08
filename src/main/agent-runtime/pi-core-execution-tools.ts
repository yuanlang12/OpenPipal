import { readFile } from 'node:fs/promises'
import { Type } from 'typebox'
import type { ContextTool, ExecutionEnv, ExecutionToolContext } from '../execution-env'
import {
  createEnvEditTool,
  createEnvReadTool,
  createEnvShellTool,
  createEnvWriteTool,
  type BashTool,
  type EnvToolOptions
} from '../coding-agent-tools'
import {
  OPENPIPAL_EXECUTE_CODE_TIMEOUT_SECONDS,
  OPENPIPAL_DEFAULT_SHELL_TIMEOUT_SECONDS,
  OPENPIPAL_MAX_SHELL_TIMEOUT_SECONDS,
  OpenPipalNodeExecutionEnv,
  type OpenPipalExecutionPolicy
} from '../openpipal-execution-env'
import { forceSequentialHarnessTool } from './pi-core-tool-adapter'
import { processPiCoreReadImage } from './pi-core-read-image'
import {
  createOpenPipalFindTool,
  createOpenPipalGrepTool,
  createOpenPipalLsTool,
  localSearchBackend,
  type OpenPipalSearchBackend
} from './openpipal-search-tools'
import { CloudModeExecutionEnv } from '../cloud-computer-env'
import { cloudSearchBackend } from '../cloud-computer-search'
import {
  allowCloudComputerSite,
  cloudComputerOwner,
  cloudComputerSites,
  openCloudExecutionEnv,
  type CloudComputerOpenStatus,
  type CloudComputerOwner
} from '../cloud-computer-manager'
import { resolveCodeExecutionLanguage } from '../code-execution-language'
import { getDataRoot } from '../data-root'
import { allowConversationSite, allowedConversationSites } from '../local-site-access'
import { isSandboxed, listSandboxSites } from '../sandbox-manager'
import type { SandboxTenant } from '../pi-security'
import { listGlobalSkillDirs } from '../openpipal-skill-sources'
import {
  OPENPIPAL_MAX_CAPTURE_BYTES_PER_STREAM,
  OPENPIPAL_MAX_TOTAL_OUTPUT_BYTES
} from '../openpipal-execution-env'

export interface PiCoreExecutionToolBundle {
  tools: ContextTool<ExecutionToolContext>[]
  toolContext: ExecutionToolContext
  executeCode(request: {
    command: string
    workingDir: string
    signal?: AbortSignal
    source?: { language: 'python' | 'javascript' | 'bash'; code: string }
  }): Promise<{ stdout: string; stderr: string; exitCode: number }>
  dispose(): Promise<void>
}

/** The schema the model has always seen for bash (the coding agent words `command` as "Shell command"). */
const BASH_PARAMETERS = Type.Object({
  command: Type.String({ description: 'Bash command to execute' }),
  timeout: Type.Optional(Type.Number({ description: 'Timeout in seconds (optional, no default timeout)' }))
})

function createOpenPipalBashTool(env: ExecutionEnv): BashTool {
  const tool = createEnvShellTool(env)
  return {
    ...tool,
    description: tool.description.replace(
      'Optionally provide a timeout in seconds.',
      `The default timeout is ${OPENPIPAL_DEFAULT_SHELL_TIMEOUT_SECONDS} seconds and the maximum is ${OPENPIPAL_MAX_SHELL_TIMEOUT_SECONDS} seconds.`
      // 下载被沙箱代理挡回 403 时该怎么办：给事实和出路，免得模型把"这个站下不了"当成"这件事做不了"
      // （2026-11-13 评测实案：从 CDN 下 3D 库拿到 403，组长 70 秒后直接宣布无法交付）
    ) + ' If a download fails with a proxy 403, that site is outside the sandbox allowlist — it does not mean the task is blocked: get libraries from the package registries instead (e.g. `npm pack three` then extract, `pip download`, or github.com), or build what you need yourself.',
    parameters: BASH_PARAMETERS,
    execute(toolCallId, params, signal, onUpdate) {
      // Passing the product default into the tool keeps its timeout wording
      // ("timed out after 120 seconds") instead of "undefined seconds".
      const timeout = params.timeout ?? OPENPIPAL_DEFAULT_SHELL_TIMEOUT_SECONDS
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new Error('Invalid timeout: must be a finite number of seconds')
      }
      if (timeout > OPENPIPAL_MAX_SHELL_TIMEOUT_SECONDS) {
        throw new Error(
          `Invalid timeout: OpenPipal allows at most ${OPENPIPAL_MAX_SHELL_TIMEOUT_SECONDS} seconds`
        )
      }
      return tool.execute(toolCallId, { ...params, timeout }, signal, onUpdate)
    }
  }
}

/** Windows 才有 PowerShell 实体；别的平台上 COMMON_TOOLS 里那个名字只是占位（同扩展未连接时的 browser_*）。 */
export function offersPowerShellTool(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}

/**
 * 不另起一份 powershell 工具：拿产品化的 bash 工具换名字、换说明、换执行环境——同一份输出截断 /
 * 进度节流 / 退出码措辞，只是命令交给一个以 PowerShell 为 shell 的 OpenPipalNodeExecutionEnv。
 */
function createOpenPipalPowerShellTool(
  powerShellEnv: OpenPipalNodeExecutionEnv
): BashTool {
  const bash = createOpenPipalBashTool(powerShellEnv)
  return {
    ...bash,
    name: 'powershell',
    label: 'powershell',
    description: bash.description.replace(
      'Execute a bash command in the current working directory.',
      'Execute a PowerShell command (pwsh, falling back to Windows PowerShell 5.1) in the current working directory. Windows only. Prefer `bash` (Git Bash) for POSIX-style commands and scripts; use this tool for Windows-native cmdlets, .ps1 scripts, the registry, services and scheduled tasks.'
    ),
    parameters: Type.Object({
      command: Type.String({ description: 'PowerShell command to execute' }),
      timeout: Type.Optional(Type.Number({ description: 'Timeout in seconds (optional)' }))
    })
  }
}

/** read / bash / edit / write bound to one environment. */
function createFileAndShellTools(env: ExecutionEnv, options: EnvToolOptions = {}): Record<
  'read' | 'bash' | 'edit' | 'write',
  ContextTool<ExecutionToolContext>
> {
  return {
    read: createEnvReadTool(env, processPiCoreReadImage, options),
    bash: createOpenPipalBashTool(env),
    edit: createEnvEditTool(env, options),
    write: createEnvWriteTool(env, options)
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

const FULL_OUTPUT = /Full output: ([^\]\n]+)\]/

/**
 * 云电脑模式下 bash 输出太长时，完整输出先落在本机临时目录（本机那份留着，read / grep 照样够得着）。
 * 再在云电脑上放一份、结果里写云上那份的路径——AI 在云上 `tail` / `cat` 它，和以前一样。
 * 云上路径和本机不同：macOS 的临时目录在 /var/folders 下，云电脑上的普通用户建不了。放不上去就照旧给本机路径。
 */
function withCloudOverflowCopy(bash: ContextTool<ExecutionToolContext>, env: CloudModeExecutionEnv): ContextTool<ExecutionToolContext> {
  const relink = async (text: string): Promise<string> => {
    const local = FULL_OUTPUT.exec(text)?.[1]
    if (!local) return text
    try {
      const target = await env.cloud.createTempFile({ prefix: 'pi-bash-', suffix: '.log' })
      if (!target.ok) return text
      const written = await env.cloud.writeFile(target.value, await readFile(local))
      return written.ok ? text.replace(`Full output: ${local}`, `Full output: ${target.value}`) : text
    } catch {
      return text
    }
  }
  return {
    ...bash,
    async execute(toolCallId, params, signal, onUpdate, context) {
      let result: Awaited<ReturnType<typeof bash.execute>>
      try {
        result = await bash.execute(toolCallId, params, signal, onUpdate, context)
      } catch (error) {
        // 超时、取消时截断提示在错误信息里（非零退出是带 isError 的结果，走下面）
        if (error instanceof Error) error.message = await relink(error.message)
        throw error
      }
      const [first, ...rest] = result.content
      if (first?.type !== 'text') return result
      const text = await relink(first.text)
      const cloudPath = FULL_OUTPUT.exec(text)?.[1]
      const details = cloudPath && result.details ? { ...(result.details as object), fullOutputPath: cloudPath } : result.details
      return { ...result, content: [{ ...first, text }, ...rest], details }
    }
  }
}

/**
 * 云电脑上的那一套：工具和本机一模一样（read / bash / edit / write / grep / find / ls，execute_code 照常），
 * AI 在本机和云电脑之间切换时手里的工具一个不变。只是换了执行环境——命令在云电脑上跑，
 * 文件按路径分（App 自己的文件留在本机，见 CloudModeExecutionEnv）。没有 powershell：云电脑是 Linux。
 */
export function buildCloudExecutionTools(env: CloudModeExecutionEnv): PiCoreExecutionToolBundle {
  // 搜索跟着文件走：搜 App 自己的文件（记忆、技能）用本机 worker，别的在云电脑上搜
  const search: OpenPipalSearchBackend = (request, context, signal, timeoutMs) =>
    env.staysLocal(request.rootPath)
      ? localSearchBackend(request, context, signal, timeoutMs)
      : cloudSearchBackend(request, context, signal, timeoutMs)
  const { read, bash, edit, write } = createFileAndShellTools(env, { expandHomeInEnv: true })
  const tools: ContextTool<ExecutionToolContext>[] = [
    read,
    withCloudOverflowCopy(bash, env),
    edit,
    write,
    createOpenPipalGrepTool({}, search),
    createOpenPipalFindTool({}, search),
    createOpenPipalLsTool({}, search)
  ]
  let disposed = false
  return {
    tools: tools.map(forceSequentialHarnessTool),
    toolContext: { env },
    // execute_code 在本机把代码存成本机的临时文件；云电脑看不到那个文件，照原文在云上存一份再跑
    async executeCode(request) {
      if (!request.source) throw new Error('execute_code on the cloud computer needs the code itself')
      const spec = resolveCodeExecutionLanguage(request.source.language, 'linux')
      if (!spec) throw new Error(`Unsupported language: ${request.source.language}`)
      const file = await env.cloud.createTempFile({ prefix: 'openpipal-code-', suffix: `.${spec.extension}`, abortSignal: request.signal })
      if (!file.ok) throw file.error
      try {
        const written = await env.cloud.writeFile(file.value, request.source.code, request.signal)
        if (!written.ok) throw written.error
        const result = await env.exec(`${spec.runner} ${shellQuote(file.value)}`, {
          timeout: OPENPIPAL_EXECUTE_CODE_TIMEOUT_SECONDS,
          abortSignal: request.signal
        })
        if (!result.ok) throw result.error
        return result.value
      } finally {
        void env.cloud.remove(file.value, { force: true })
      }
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      await env.cleanup()
    }
  }
}

/** 云电脑模式下仍在本机读写的：App 数据目录（记忆、附件、产出、团队）、各处技能目录、App 自带资源 */
export function cloudModeLocalRoots(): string[] {
  const roots = [getDataRoot(), ...listGlobalSkillDirs()]
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) roots.push(process.resourcesPath)
  return roots
}

const CLOUD_EXECUTION_POLICY: OpenPipalExecutionPolicy = {
  defaultTimeoutSeconds: OPENPIPAL_DEFAULT_SHELL_TIMEOUT_SECONDS,
  maxTimeoutSeconds: OPENPIPAL_MAX_SHELL_TIMEOUT_SECONDS,
  maxCaptureBytesPerStream: OPENPIPAL_MAX_CAPTURE_BYTES_PER_STREAM,
  maxTotalOutputBytes: OPENPIPAL_MAX_TOTAL_OUTPUT_BYTES
}

/**
 * 云电脑只放名单里的网站时，AI 手里多这一个工具：名单写在工具说明里，不进系统提示词——
 * 只有开着云电脑的轮次才带上（所有者 2026-09-29 定：跟着云电脑这个工具走，别默认注入占上下文）。
 * 真机上 AI 撞上名单外的网站要自己试 4 条命令才明白是被挡了，名单事先写明就省了这一圈。
 * 调用时先弹卡片（pi-security 判 needs_confirmation 且每次都问），用户点允许才会走到 execute。
 */
function createRequestSiteAccessTool(owner: CloudComputerOwner, sites: string[]): ContextTool<ExecutionToolContext> {
  return {
    name: 'request_site_access',
    label: 'request_site_access',
    description: [
      `The cloud computer can only reach these sites: ${sites.length ? sites.join(', ') : '(none)'}. A "*." entry covers every subdomain.`,
      'Anything else is blocked: curl fails with "SSL routines::unexpected eof" (https) or "Empty reply from server" (http), and other tools, protocols or raw IPs fail the same way — do not try to get around it.',
      'Call this tool when the task needs a site that is not on the list. The user sees a card with the site and your reason; if they allow it, this cloud computer can reach that site from then on.',
      'One site per call. If the user declines, do not ask for the same site again — tell them what you needed it for. The local computer is not affected by this list.'
    ].join('\n'),
    parameters: Type.Object({
      site: Type.String({ description: 'Domain to reach, e.g. example.com; use *.example.com to include its subdomains' }),
      reason: Type.String({ description: 'Why the task needs it, one short sentence in the user\'s language — shown to the user as is' })
    }),
    async execute(_toolCallId, params) {
      const { site } = params as { site: string }
      const allowed = await allowCloudComputerSite(owner, site)
      return {
        content: [{ type: 'text', text: `Allowed: the cloud computer can now reach ${site}. Sites it can reach: ${allowed.join(', ')}` }],
        details: {}
      }
    }
  }
}

/**
 * 同一个申请工具的本机版：本机的命令在 OS 沙箱里跑，默认只连得上装包、取代码那几处，
 * Pal 要下一张图、一段音频、读一个网页时用它申请。批过的只记在这条对话里（local-site-access），
 * 只有这条对话的命令多连得上（sandbox-manager 的 wrapCommandWithSites）。
 * 和云电脑那份一样：名单写在工具说明里、不进系统提示词；调用时先弹卡片，每个网站都要用户本人点。
 * 沙箱没开时不给这个工具——那时命令上网不经名单，每条命令本来就要用户点头。
 */
function createLocalSiteAccessTool(conversationId: string): ContextTool<ExecutionToolContext> {
  const sites = Array.from(new Set([...listSandboxSites(), ...allowedConversationSites(conversationId)]))
  return {
    name: 'request_site_access',
    label: 'request_site_access',
    description: [
      `Shell commands and code on this computer run in a sandbox that can only reach these sites: ${sites.length ? sites.join(', ') : '(none)'}. A "*." entry covers every subdomain.`,
      'Anything else is blocked: curl fails with "CONNECT tunnel failed, response 403", and other tools fail the same way — do not try to get around it. web_search is not limited by this list.',
      'Call this tool when the task needs another site: to download an image, a font, an audio or video clip the work needs, or to read a page or call an API with curl. The user sees a card with the site and your reason; if they allow it, commands in this conversation can reach that site.',
      'One site per call, and ask for the host the file is really served from (often not the page you found it on, e.g. upload.wikimedia.org for Wikimedia Commons files). If the user declines, do not ask for the same site again — tell them what you needed it for.'
    ].join('\n'),
    parameters: Type.Object({
      site: Type.String({ description: 'Domain to reach, e.g. example.com; use *.example.com to include its subdomains' }),
      reason: Type.String({ description: 'Why the task needs it, one short sentence in the user\'s language — shown to the user as is' })
    }),
    async execute(_toolCallId, params) {
      const { site } = params as { site: string }
      const allowed = allowConversationSite(conversationId, site)
      return {
        content: [{ type: 'text', text: `Allowed: commands in this conversation can now reach ${site}. Sites allowed in this conversation: ${allowed.join(', ')}` }],
        details: {}
      }
    }
  }
}

export interface OpenedCloudExecutionTools {
  bundle: PiCoreExecutionToolBundle
  status: CloudComputerOpenStatus
  staysLocal(requestedPath: string): boolean
}

/**
 * 开（或叫醒）这条对话的云电脑，给出这一轮 AI 用的执行工具。团队话题用团队那台，别的对话一台一个。
 * 开不起来（没配 key、断网）就原样抛出——开关开着却悄悄在本机干活，比报错更糟。
 */
export async function openCloudExecutionTools(options: {
  conversationId: string
  teamId?: string
  /** 本机那一半（App 自己的文件）的工作目录，与本机模式同一个 */
  workingDir: string
}): Promise<OpenedCloudExecutionTools> {
  const owner = cloudComputerOwner(options.conversationId, options.teamId)
  const opened = await openCloudExecutionEnv(owner, CLOUD_EXECUTION_POLICY)
  const env = new CloudModeExecutionEnv(
    opened.env,
    new OpenPipalNodeExecutionEnv(options.workingDir, {}, options.conversationId),
    cloudModeLocalRoots()
  )
  const bundle = buildCloudExecutionTools(env)
  const sites = cloudComputerSites(owner)
  if (sites) bundle.tools.push(forceSequentialHarnessTool(createRequestSiteAccessTool(owner, sites)))
  return {
    bundle,
    status: opened.status,
    staysLocal: requestedPath => env.staysLocal(requestedPath)
  }
}

/** Build one conversation-scoped public pi-core execution environment. */
export function buildPiCoreExecutionTools(
  workingDir: string,
  executionPolicy: Partial<OpenPipalExecutionPolicy> = {},
  /** 只用于 git 项目授权的「本次对话」那一半；不传 = 只认持久授权。 */
  conversationId?: string,
  /** 与安全员同一份身份（Pal / 团队）：OS 沙箱按它加租户墙。不传 = 默认助手，沙箱与以前一样 */
  tenant?: SandboxTenant
): PiCoreExecutionToolBundle {
  const env = new OpenPipalNodeExecutionEnv(workingDir, executionPolicy, conversationId, 'bash', tenant)
  const powerShellEnv = offersPowerShellTool()
    ? new OpenPipalNodeExecutionEnv(workingDir, executionPolicy, conversationId, 'powershell', tenant)
    : null
  const { read, bash, edit, write } = createFileAndShellTools(env)
  const tools: ContextTool<ExecutionToolContext>[] = [
    read,
    bash,
    ...(powerShellEnv ? [createOpenPipalPowerShellTool(powerShellEnv)] : []),
    edit,
    write,
    createOpenPipalGrepTool(),
    createOpenPipalFindTool(),
    createOpenPipalLsTool(),
    ...(conversationId && isSandboxed() ? [createLocalSiteAccessTool(conversationId)] : [])
  ]
  let disposed = false
  return {
    tools: tools.map(forceSequentialHarnessTool),
    toolContext: { env },
    async executeCode(request) {
      const result = await env.exec(request.command, {
        timeout: OPENPIPAL_EXECUTE_CODE_TIMEOUT_SECONDS,
        abortSignal: request.signal
      })
      if (!result.ok) throw result.error
      return result.value
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      await env.cleanup()
      await powerShellEnv?.cleanup()
    }
  }
}
