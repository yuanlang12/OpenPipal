import { homedir } from 'os'
import { join } from 'path'
import { TOOL_RULES } from '../app-config'
import { resolveExecutionAgent, resolveExecutionRoleName } from '../agent-overrides'
import { readMeMd, readToolsConfig } from '../agent-workspace-store'
import { intersectToolsConfig, resolveTeamScope } from '../team-store'
import { listConversationArtifacts, coarseTypeFromFile } from '../artifact-store'
import { getArtifactStore } from '../artifact-registry'
import { conversationUploadsDir } from '../chat-uploads'
import { formatCliPrompt } from '../cli-registry'
import type { ModelConfig } from '../config-manager'
import { getConfiguredWorkingDir, isAutoMemoryEnabled } from '../config-manager'
import { buildMemoryContext } from '../memory-store'
import { formatMemoriesForPrompt, getRecentMemories } from '../memory-manager'
import { getMcpToolIndex, hasVisibleMcpServer } from '../mcp-manager'
import { buildModelPromptAdapterSection } from '../model-prompt-adapter'
import { getDefaultRole, getRoleConfig } from '../role-manager'
import { getCurrentConfig, getEnvironmentSnapshot, isDockedToTargetApp } from '../window-tracker'
import type { AgentOverrides, ChatSource } from './contracts'
import { dataPath, outputsDirFor } from '../data-root'
import { buildProjectContextPrompt, projectContextSnapshot } from './project-context'
import { E2B_HOME as CLOUD_COMPUTER_HOME } from '../cloud-computer-env'
import type { CloudComputerOpenStatus } from '../cloud-computer-manager'
import { takeMcpAppContextPrompt } from '../mcp-app-context'

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Windows 上把 shell 的形状说清楚：`bash` 是 Git Bash（POSIX 写法、盘符 /c/…），Windows 原生的
 * cmdlet / 注册表 / 服务走 `powershell`；这台机器没有 OS 沙箱。macOS / Linux 一个字不加——那里的
 * 提示词与此前逐字节相同。这是事实陈述不是纪律：模型不知道自己跑在哪个系统上，缺的是数据。
 */
export function platformShellNote(platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return ''
  return '\n运行环境：Windows。`bash` 工具跑的是 Git Bash（POSIX 写法，盘符写成 /c/…）；Windows 原生命令（cmdlet、注册表、服务、.ps1）用 `powershell` 工具。这台机器没有系统沙箱，命令以用户的账号权限直接执行——不要碰凭据文件，删除类操作先说明再做。'
}

/**
 * `workingDir` 必须传**运行时真正会用的那个目录**（resolveOpenPipalWorkingDirectory 的结果），
 * 不是在这里现推的默认值。原来两个分支各自拼默认路径，于是用户在会话里选了仓库之后，
 * 提示词还在说工作目录是 Agent 自己的草稿区——模型照着这句话去找文件，找不到。
 */
/**
 * 云电脑开着时工作目录那一行换成云上的，并把「哪些在云上、哪些还在用户电脑上」说清楚。
 * 记忆、技能、资产库这些路径不变：它们是 App 的文件，云电脑模式下文件工具按完整路径照旧在本机读写。
 */
function cloudComputerNote(): string {
  return `\n云电脑：本对话开着云电脑（Ubuntu Linux）。bash 和代码执行都在云电脑上跑；read / write / edit / grep / find / ls 访问 \`${CLOUD_COMPUTER_HOME}\` 等路径时也在云电脑上。`
    + 'App 自己的文件（下面列出的记忆、技能、资产库、产出，以及用户上传的附件）还在用户的电脑上，用这几个文件工具按完整路径访问，bash 碰不到它们。'
    + '用户电脑上的其他文件云电脑上看不到，需要时请用户上传。'
}

function buildWorkspaceLayoutPrompt(
  workspaceId: string | undefined,
  memoryEnabled: boolean,
  workingDir: string,
  assetLibrary: string,
  cloud = false
): string {
  const home = process.env.HOME || '~'
  const environmentNote = cloud ? cloudComputerNote() : platformShellNote()
  // 云电脑是一次性机器、下载受上网名单管着：装系统软件可以用 sudo（2026-09-29 所有者拍板，pi-security 同步放行）
  const noSudoRule = cloud
    ? '- 云电脑上装系统软件可以用 sudo（如 `sudo apt-get install -y …`）\n'
    : '- 不要用 sudo，不要安装到全局路径\n'
  // 记忆关闭时整段撤掉：留着等于让模型照着一个用户已关掉的子系统读写，属悬空指令
  const memoryFormat = !memoryEnabled ? '' : `
**记忆文件格式（每个文件是一条记忆）：**
\\\`\\\`\\\`markdown
---
name: 记忆主题
description: 一句话摘要
type: user|project|feedback|reference
scope: global
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---

记忆正文（Markdown）
\\\`\\\`\\\``

  if (workspaceId) {
    const agentDir = `${home}/.openpipal/agents/${workspaceId}/`
    const meMd = readMeMd(workspaceId)
    const meMdSection = meMd ? `\n\n## 关于用户\n\n${meMd}` : ''
    const workspaceDir = workingDir
    const memoryRules = memoryEnabled
      ? `- 新记忆 → \`write\` 到 \`${agentDir}memory/{topic}.md\`\n- 搜索记忆 → \`grep\` 搜索 \`${agentDir}memory/\`\n`
      : ''
    return `

## 你的工作空间

位置：\`${agentDir}\`
工作目录：\`${workspaceDir}\`（你的 bash/代码执行都在这个目录下运行，安装依赖也在这里）${environmentNote}

\`\`\`
${agentDir}
├── agent.md                 # 你的人格（已在 system prompt 中）
├── me.md                    # 用户画像
├── memory/{name}.md          # 长期记忆
├── skills/{name}/SKILL.md    # 专属技能
├── tools/config.json         # 工具配置
├── workspace/                # 默认工作目录（用户没另选目录时就在这里干活）
└── outputs/                  # 产物目录（generate_document 产出、对用户可见的文档）
\`\`\`

**规则：**
- 所有文件操作、代码执行、依赖安装都在 \`${workspaceDir}\` 内进行
${noSudoRule}- npm/pip 依赖用本地安装（\`npm install\` 而非 \`npm install -g\`）
- 新技能 → \`write\` 到 \`${agentDir}skills/{skill-name}/SKILL.md\`
${memoryRules}- 生成给用户的文档（generate_document）会自动保存到 \`${agentDir}outputs/\`，用户可在右侧 workspace 的"产物"区块看到
${memoryFormat}${meMdSection}
`
  }

  // 工作目录会跟着用户选的项目走，资产库不会——它是本助手的跨会话素材，永远住在数据目录里。
  // 两者曾经共用一个变量，于是用户一选仓库，资产库路径就跟着漂进了别人的项目里。
  const globalMemoryRules = memoryEnabled
    ? `- 新记忆 → \`write\` 到 \`${home}/.openpipal/memory/{topic}.md\`\n- 搜索记忆 → \`grep\` 搜索 \`${home}/.openpipal/memory/\`\n`
    : ''
  return `

## 你的工作空间

位置：\`${home}/.openpipal/\`
工作目录：\`${workingDir}\`（你的 bash/代码执行都在这个目录下运行，安装依赖也在这里）${environmentNote}

\`\`\`
${home}/.openpipal/
├── workspace/                 # 默认工作目录与素材区（用户没另选目录时就在这里干活）
│   └── assets/<助手>/          # 内置助手各自的资产库；本助手的在 ${assetLibrary} ⭐（需要素材时 ls/read）
├── skills/{name}/SKILL.md     # 全局技能库
├── memory/{name}.md            # 全局记忆
├── agents/{id}/                # 独立 Agent 工作空间
└── outputs/<会话id>/            # 本会话的导出文件、生成的文档、自检截图（根下是历史遗留，别的会话的目录不属于本次）
\`\`\`

**规则：**
- 所有文件操作、代码执行、依赖安装都在 \`${workingDir}\` 内进行
${noSudoRule}- 新技能 → \`write\` 到 \`${home}/.openpipal/skills/{skill-name}/SKILL.md\`；从 GitHub 装现成技能可 bash \`git clone --depth 1 <仓库> ${home}/.openpipal/skills/<name>\`，保存后立即生效无需重启
${globalMemoryRules}
**资产库**：你的专属资产库在 \`${assetLibrary}\`（跟工作目录无关，换项目也不变）。做视觉/设计/文案/写作类、需要品牌或参考素材时，用 \`ls\` 扫一眼它，有就 \`read\` 进来当锚点；没有且任务对品牌敏感 → \`ask_user\` 让用户补充，别凭空造风格。注意：库里是**跨会话常驻**素材（历史项目遗留物可能混在其中）——只引用与当前任务明确相关的文件；本次会话的专属来源以 <conversation-brief> 里的 initial-assets 为准，优先于库。
${memoryFormat}
`
}

function formatArtifactAge(deltaMs: number): string {
  if (deltaMs < 60_000) return '刚刚'
  const minutes = Math.floor(deltaMs / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function buildArtifactInventoryPrompt(conversationId?: string): string {
  if (!conversationId) return ''
  let entries: ReturnType<typeof listConversationArtifacts>
  try {
    entries = listConversationArtifacts(conversationId)
  } catch {
    return ''
  }
  if (entries.length === 0) return ''

  const shown = entries.slice(-15)
  const omitted = entries.length - shown.length
  const now = Date.now()
  const lines = shown.map((entry) => {
    const record = getArtifactStore().getRecord(entry.id)
    const type = record?.type || (entry.file.endsWith('.json') ? 'json' : coarseTypeFromFile(entry.file))
    const age = entry.mtimeMs ? formatArtifactAge(now - entry.mtimeMs) : ''
    return `- ${entry.id} · ${escapeXml(entry.title || record?.title || '(无标题)')} · ${type}${age ? ` · 最后真实修改: ${age}` : ''}`
  })
  return (
    '\n\n<session-artifacts>\n' + lines.join('\n') + '\n</session-artifacts>\n' +
    (omitted > 0
      ? `以上是本会话**最近的 ${shown.length} 个**产物（旧在上新在下），另有 ${omitted} 个更早产物未列出——用户提到清单之外的旧产物时，直接用它的**标题**调 edit_artifact/create_artifact，系统会按标题解析，别新建。`
      : '以上是本会话已存在的全部产物（旧在上新在下）。') +
    '用户要求修改/迭代/重做任何已有产物时：**直接用清单里的 id**（或标题）调 edit_artifact（小改）或 create_artifact 带同 id（整篇重做，原地替换）。禁止因为"找不到"而新建同类产物，禁止凭记忆编 id。' +
    '不确定某个产物**现在**长什么样时，先用 read_artifact 读一遍原文，再动手 edit_artifact——别凭记忆猜片段，old_string 逐字不一致会不命中。' +
    '"最后真实修改"时间是磁盘事实：如果对话中声称做过某次修改、但对应产物的修改时间早于那次声称，说明那次修改实际未执行，以磁盘状态为准。'
  )
}

function buildConversationBriefPrompt(
  overrides: AgentOverrides | undefined,
  roleName: string,
  projectContextInjected: boolean
): string {
  if (!overrides) return ''
  const { projectName, roleBrief, initialAssets } = overrides
  const currentBrief = roleBrief?.[roleName] || {}
  const hasBrief = Object.keys(currentBrief).length > 0
  const hasAssets = !!initialAssets?.length
  if (!hasBrief && !hasAssets && !projectName) return ''

  const lines = ['\n\n<conversation-brief>']
  if (projectName) lines.push(`  <project>${escapeXml(projectName)}</project>`)
  if (hasBrief) {
    lines.push('  <role-brief>')
    for (const [key, value] of Object.entries(currentBrief)) {
      lines.push(`    <${key}>${escapeXml(Array.isArray(value) ? value.join(', ') : String(value ?? ''))}</${key}>`)
    }
    lines.push('  </role-brief>')
  }
  if (hasAssets) {
    lines.push('  <initial-assets>')
    for (const asset of initialAssets!) {
      lines.push(`    <asset category="${asset.category}" path="${escapeXml(asset.path)}" source="${asset.sourceType}">${escapeXml(asset.fileName)}</asset>`)
    }
    lines.push('  </initial-assets>')
  }
  lines.push('</conversation-brief>\n')
  lines.push('上面是用户在新建对话时**明确填写/点选**的前置信息——它们是用户已经做出的决定，不是参考建议。<role-brief> 里的每个字段直接采纳执行：交付形态类字段（如 taskType）就是最终产出形态，**禁止**根据对话措辞重新推断任务类型，也不要把它当开放问题再问一遍。只有用户在对话中明确改口时才以新指示为准。')
  if (hasAssets) {
    lines.push('', '**资产读取规则**（按 source 类型用对应工具，不要凭空忽略）：')
    lines.push('- source="upload" 或 "screenshot" → path 是本地文件，用 `read` 工具读（图片直接读，文本/md 也直接读）')
    // Figma 没有内置读法：官方 MCP 只接它名单上的客户端（2026-11-27 实测登记被 403），所以看用户有没有自己连上一个能读的；
    // 连上了就用，没连上照旧如实说读不了——以前这里写死「读不了」，用户连上了 Figma 的服务 Pal 也不去用
    lines.push('- source="figma" → path 是 Figma 链接。先用 mcp_execute 的 tools.search("figma") 看有没有已连接的、能读 Figma 的工具：有 → 用它读这个链接（链接里 /design/ 或 /file/ 后面那一段是文件 key，node-id 是具体哪一块），读到的内容才算数；没有 → **如实告诉用户现在读不了这个 Figma 链接**——要读得先在「插件 → 工具」里连上一个 Figma 的 MCP 服务，或请对方贴设计截图（source="screenshot"）、导出代码/token。绝不要假装读过或凭记忆编造其内容')
    const entryDocStep = projectContextInjected
      ? '①入口文档（AGENTS.md/CLAUDE.md）已在 <project_context> 里原文注入，**不要重复 read**；只补读 README/package.json 这类它没覆盖的'
      : '①优先读 README/AGENTS.md/package.json 等入口文档（信息密度最高）'
    lines.push('- source="codebase" → path 可能是本地目录或 GitHub URL。本地目录的标准动线：' + entryDocStep + '②用**专用 ls 工具**看顶层结构（不要 bash 跑 ls -la/find——噪音大；专用 ls/find/grep 遵循仓库 ignore 规则并带遍历/输出硬上限）③找具体内容用 grep 定位再 read。**禁止全量遍历读完整个库**；GitHub 可走 deepwiki MCP 分析')
    lines.push('- category="design-system" → path 是设计系统文件夹：**先读其中 SKILL.md**，再按其指引读 README/tokens/组件文件；组件目录里每个组件的 `.prompt.md` 是该组件的权威用法说明——要用/复刻哪个组件，动手前先读它对应的 .prompt.md。产出必须遵循它的 tokens、组件与禁令——设计系统优先于任何自选审美')
    lines.push('- 选了设计系统且交付 dc 产物时：把 token 文件的 `:root { --… }` 声明块**原样拷进 helmet `<style>`**（dc 样式例外之一，见 dc-authoring 技能），正文样式一律 `var(--token)` 引用——禁止把 token 值手抄成字面量，手抄=断链，用户改主题无法全局联动')
    if (initialAssets!.some((asset) => asset.category === 'role-system')) {
      lines.push('- category="role-system" → path 是本助手的长期档案文件夹（如教师的个人教学风格）：**先读其中「风格.md」**，再按当前任务读取它指向的相关子内容。这里只能是用户本人确认过的个人选择、判断、经验和偏好；它是需要结合情境采用的专业参考，不是学校规定或强制模板。当前任务、学生与班级的真实情况优先，冲突时说明为什么本次需要调整。旧档案若还没有「风格.md」，才兼容读取根目录的 SKILL.md；不要继续沿用或写回旧结构')
    }
    lines.push('除 codebase 目录外，任何资产你都应该**在开工前读完**（codebase 按上一条渐进式读取）。只看 path 不读 = 丢失用户给的最关键上下文。')
  }
  return lines.join('\n')
}

const MEMORY_SNAPSHOT_CAP = 30
const memoryContextSnapshots = new Map<string, string>()

function memoryContext(conversationId: string, roleName: string): string {
  const snapshotKey = `${conversationId}:${roleName}`
  const cached = memoryContextSnapshots.get(snapshotKey)
  if (cached !== undefined) return cached
  const built = buildMemoryContext(conversationId) || formatMemoriesForPrompt(getRecentMemories(roleName, 5))
  if (memoryContextSnapshots.size >= MEMORY_SNAPSHOT_CAP) {
    const oldest = memoryContextSnapshots.keys().next().value
    if (oldest !== undefined) memoryContextSnapshots.delete(oldest)
  }
  memoryContextSnapshots.set(snapshotKey, built)
  return built
}

/**
 * 只读档的提示段。
 *
 * 工具已经在 `filterOpenPipalTools` 那层收窄了，模型压根看不到 write / edit / bash——
 * 但"看不见"和"知道自己现在不能动手"是两回事：不说清楚，它会把"没有编辑工具"当成
 * 环境故障，去试 execute_code、试 bash、试各种绕法，白烧几轮。说清楚了它就转去汇报。
 *
 * 顺带解决角色提示词里"改用 `edit` 做精确替换"这句在只读档下变成假话的问题
 * （tests/unit/role-prompt-tool-drift.test.ts 盯的就是这类漂移）。
 */
function buildPermissionTierPrompt(tier: AgentOverrides['permissionTier']): string {
  if (tier !== 'readonly') return ''
  return `

## 本次会话是只读档

用户把这次会话设成**只看不动**。你手上只有读取类工具（\`read\` / \`ls\` / \`find\` / \`grep\` / 截屏 / 搜索），
**没有 \`write\` / \`edit\` / \`bash\`，也没有任何会改动东西的工具**。角色提示词里凡是让你动手的话
（改文件、跑测试、跑构建），这一档一律不适用——别说"我改一下""我跑一下"，那些现在做不到。

该做的是：把问题查清楚，然后讲结论——哪几个文件、哪几行、建议怎么改、你的判断依据是什么。
真要动手，告诉用户切到"自动审核"档，**不要自己找绕法**。`
}

export interface PreparedOpenPipalSystemPrompt {
  skillContext: { workspaceId?: string; roleName: string; agentId?: string }
  render(skillPromptSection?: string): string
}

/** Capture volatile prompt inputs once before any asynchronous resource load. */
export function prepareOpenPipalSystemPrompt(
  source: ChatSource,
  overrides?: AgentOverrides,
  options?: { stablePrefix?: boolean; modelConfig?: ModelConfig }
): PreparedOpenPipalSystemPrompt {
  const config = getCurrentConfig()
  // Resolve the execution's captured role once. Only contexts that predate the
  // roleName contract (voice/subagent compatibility paths) fall back to the UI
  // default, and that fallback is still captured synchronously here.
  const executionRoleName = resolveExecutionRoleName(overrides)
  const role = getRoleConfig(executionRoleName) || getDefaultRole()
  // 统一身份：记忆开关、素材库、记忆命名空间、技能作用域都从这个 Agent 的档案取（内置角色的档案与角色表同源）
  const agent = resolveExecutionAgent(overrides)
  // pi-core loads skills asynchronously after this preparation step. Pin the
  // compatibility resolution onto the same overrides object so its later tool
  // composition cannot observe another conversation's global role.
  if (overrides && overrides.roleName === undefined) overrides.roleName = role.name
  if (overrides && overrides.agentId === undefined) overrides.agentId = agent.id
  const stablePrefix = !!options?.stablePrefix
  const basePrompt = overrides?.systemPrompt || role.systemPrompt
  const modelAdapter = buildModelPromptAdapterSection(options?.modelConfig)
  // 记忆总闸：全局开关关掉时，注入与提示词里的记忆指引一并撤掉，避免"半关"
  const memoryOn = isAutoMemoryEnabled() && agent.policies.memory
  // 云电脑开着：AI 干活的目录在云上，本机选的项目目录它碰不到，项目入口文档也就不读
  const cloud = overrides?.cloudComputer === true
  const effectiveWorkingDir = cloud ? CLOUD_COMPUTER_HOME : resolveOpenPipalWorkingDirectory(overrides).workingDir
  const assetLibrary = `${agent.assetsDir}/`
  const workspace = buildWorkspaceLayoutPrompt(overrides?.workspaceId, memoryOn, effectiveWorkingDir, assetLibrary, cloud)
  // 项目入口文档（AGENTS.md / CLAUDE.md）：只有工作目录确实指向用户的项目、且那里真有
  // 这份文件时才有内容。默认工作目录在 Agent 自己的数据区，project-context 直接返回空串
  // ——不用这个能力的会话在提示词里看不到任何痕迹。
  const projectContext = cloud
    ? ''
    : stablePrefix && overrides?.conversationId
      ? projectContextSnapshot(overrides.conversationId, effectiveWorkingDir)
      : buildProjectContextPrompt(effectiveWorkingDir)
  // ClassIn UID 只在本会话确实挂载了 classin 工具时才注入。
  // 原来的条件是「环境变量有值就注入」,于是默认助手这种跟 ClassIn 毫无关系的会话
  // 也会在系统提示里拿到用户 UID —— 被问「你是谁」时模型会顺口把它报出来,
  // 而且每一次请求都把这个标识发给用户配置的第三方端点。
  // 凭据只该在用得上它的工具在场时才进上下文。
  const classinUid = process.env.CLASSIN_SID || ''
  const classinMounted = classinUid !== '' && hasVisibleMcpServer('classin', overrides?.conversationId)
  const userContext = classinMounted
    ? `\n\n当前用户的 ClassIn UID 是 ${classinUid}，在调用 ClassIn 相关工具时，使用此 UID 作为 mainTeacherUid 和 teacherUid。`
    : ''
  // 前台应用名只有在**真的挂靠**时才进提示词。
  // 原来的条件是 displayName !== processName —— 那只是「这个应用在内置目标表里」的
  // 间接信号,和「用户是否同意被观察」无关:跟随开关关着也照样注入。
  const appContext = stablePrefix || !isDockedToTargetApp()
    ? ''
    : `\n\n用户当前正在使用 ${config.displayName}。`
  const now = new Date()
  const timeContext = stablePrefix
    ? ''
    : `\n\n当前真实时间：${now.toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', hour: '2-digit', minute: '2-digit' })}。凡涉及"今天/现在/最近/最新"等时间判断，一律以此为准，不要使用训练数据里的日期。`
  const memories = !memoryOn
    ? ''
    : (stablePrefix && overrides?.conversationId
        // 记忆命名空间按 Agent 分：Pal 不再和通用助手共用 memory/general/
        ? memoryContext(overrides.conversationId, agent.id)
        : (buildMemoryContext(overrides?.conversationId) || formatMemoriesForPrompt(getRecentMemories(agent.id, 5))))
  const mcpIndex = getMcpToolIndex(overrides?.conversationId)
  // 命令行工具名单留到 render() 时再取，不在这里现取：这一步必须同步（要在任何 await 之前钉住角色），
  // 而名单没探测完时现取会走同步探测、把主线程冻住两秒。调用方在 render 之前 await warmCliCache()，
  // 那时这里读到的就是缓存。算一次记住，同一份提示词多次 render 结果一致。
  let toolNames: string | undefined
  const renderToolNames = (): string => {
    if (toolNames !== undefined) return toolNames
    const cliAndMcp = mcpIndex + formatCliPrompt()
    const toolNamesTokens = Math.ceil(cliAndMcp.length / 4)
    const toolNamesThreshold = 200_000 * 0.10
    if (toolNamesTokens > toolNamesThreshold) {
      toolNames = '\n\n## 工具发现\nMCP 工具和 CLI 工具较多，名字索引已精简。请用 mcp_execute 的 tools.search(query) 按需发现 MCP 工具；CLI 工具直接用 bash 调用。'
      console.log(`[SystemPrompt] MCP+CLI 工具索引 ${toolNamesTokens} tokens 超过阈值 ${toolNamesThreshold}，切换搜索模式`)
    } else {
      toolNames = cliAndMcp
    }
    return toolNames
  }
  const permissionTier = buildPermissionTierPrompt(overrides?.permissionTier)
  const brief = buildConversationBriefPrompt(overrides, role.name, projectContext !== '')
  const artifacts = stablePrefix ? '' : buildArtifactInventoryPrompt(overrides?.conversationId)
  return {
    skillContext: { workspaceId: overrides?.workspaceId, roleName: role.name, agentId: agent.id },
    render(skillPromptSection = ''): string {
      return basePrompt + modelAdapter + appContext + timeContext + workspace + projectContext + brief + artifacts + permissionTier + TOOL_RULES + userContext + skillPromptSection + renderToolNames() + memories
    }
  }
}

export function buildOpenPipalSystemPromptCore(
  source: ChatSource,
  overrides?: AgentOverrides,
  options?: { stablePrefix?: boolean; modelConfig?: ModelConfig; skillPromptSection?: string }
): string {
  const prepared = prepareOpenPipalSystemPrompt(source, overrides, options)
  return prepared.render(options?.skillPromptSection)
}

/**
 * 每轮一句云电脑的事实：开着的话是哪台（新开的 / 原来那台 / 原来那台没了换的），关掉之后说一句回到本机。
 * 这段跟着对话记录保存、之后原样重放，AI 回头看得见自己什么时候在云上、什么时候在本机。从没开过就一个字不加。
 */
export function cloudComputerRuntimeNote(cloudComputer: boolean | undefined, status?: CloudComputerOpenStatus): string {
  if (cloudComputer === undefined) return ''
  if (cloudComputer === false) {
    return '云电脑：关着。这一轮起 bash、代码执行和文件工具都在用户自己的电脑上；之前放在云电脑上的文件这边看不到。'
  }
  const which = status === 'created'
    ? '刚开了一台新的，里面还是空的'
    : status === 'replaced'
      ? '原来那台已经不在了，换了一台新的——之前放在云电脑上的文件都没有了'
      : '还是之前那台，文件都在'
  return `云电脑：开着（${which}；工作目录 ${CLOUD_COMPUTER_HOME}）。这一轮 bash、代码执行和文件工具都在云电脑上，App 自己的文件（记忆、技能、附件、产出）仍在用户电脑上。`
}

export function buildOpenPipalRuntimeContext(
  conversationId?: string,
  cloud?: { cloudComputer?: boolean; status?: CloudComputerOpenStatus }
): string {
  const config = getCurrentConfig()
  const now = new Date()
  const time = `当前真实时间：${now.toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', hour: '2-digit', minute: '2-digit' })}。凡涉及"今天/现在/最近/最新"等时间判断，一律以此为准，不要使用训练数据里的日期。`
  const app = config.displayName !== config.processName ? `用户当前正在使用 ${config.displayName}。` : ''
  const cloudNote = cloudComputerRuntimeNote(cloud?.cloudComputer, cloud?.status)
  // 云电脑开着时 bash 碰不到本机，「先用 bash 复制进来」这句做不到，干脆不说
  const uploads = conversationId && cloud?.cloudComputer !== true
    ? `本会话图片资产目录:${conversationUploadsDir(conversationId)}(图片、音频素材都放这里:用户给出本地文件的绝对路径、或要用从网上下载的素材时,先用 bash 把文件放进该目录,再在 dc 文档里用相对路径 uploads/<文件名> 引用;不要直接引用目录外的绝对路径或网址——预览与导出都解析不了)。`
    : ''
  // 事实前移：产物落在哪直接说，模型不必去翻 outputs 根（根与别的会话目录会被拦）
  const outputs = conversationId
    ? `本会话产物目录:${outputsDirFor(conversationId)}(export_artifact / generate_document 的文件与 render_artifact 的截图都落这里,结果里带完整路径;这个目录随便 ls,outputs 根和别的会话的目录不属于本次)。`
    : ''
  // 只在 orb 时说一句：它是唯一会改变回复方式的模式（纯文本会丢）。docked/undocked 什么都不加，
  // 模型不必先调 get_environment 问一遍——之前工具描述让它每个可视化任务都先问，白花一次调用
  let orb = ''
  try {
    if (getEnvironmentSnapshot().mode === 'orb') {
      orb = '当前 OpenPipal 是悬浮球（orb）模式：用户在全屏应用里，看不到对话区。最终答复要用 present_to_user 或 ask_user 推到屏幕上，纯文本会丢。语音请求大致清楚（识别有小错也能推出意思）就直接做出来推过去；完全听不明白才用 ask_user 追问。'
    }
  } catch { /* 无窗口环境（单测/子流程）不加 */ }
  const lines = ['\n\n<runtime-context>', time]
  if (app) lines.push(app)
  if (orb) lines.push(orb)
  if (uploads) lines.push(uploads)
  if (outputs) lines.push(outputs)
  if (cloudNote) lines.push(cloudNote)
  const appContext = takeMcpAppContextPrompt(conversationId)
  if (appContext) lines.push(appContext)
  let block = lines.join('\n')
  const inventory = buildArtifactInventoryPrompt(conversationId)
  if (inventory) block += inventory
  return block + '\n</runtime-context>'
}

/** Default working directory resolution shared by both Runtime implementations. */
export function resolveOpenPipalWorkingDirectory(overrides?: AgentOverrides): {
  workspaceId?: string
  workingDir: string
  disabledTools?: string[]
  mcpServers?: ReturnType<typeof readToolsConfig>['mcpServers']
} {
  const workspaceId = overrides?.workspaceId
  let toolsConfig = workspaceId ? readToolsConfig(workspaceId) : undefined
  // 团队话题：工具边界 = 会话的 Pal 自己的（项目对话没有 Pal）∩ 团队（频道）的，只收窄（设计稿 §5 第②层）
  if (overrides?.teamId) {
    const team = resolveTeamScope(overrides.teamId, overrides.channel)
    if (team) toolsConfig = intersectToolsConfig(toolsConfig, team.toolsConfig)
  }
  return {
    workspaceId,
    workingDir: overrides?.workingDir || defaultWorkingDirFrom(toolsConfig),
    disabledTools: toolsConfig?.disabledTools,
    mcpServers: toolsConfig?.mcpServers
  }
}

/**
 * 会话没单独选目录时在哪干活：Pal 自己工具配置（tools/config.json）里设的 > 设置页选的默认 > App 自带的 workspace 目录。
 * 运行时、提示词里那行"工作目录："、输入框上的目录条、设置页显示的都从这一处取，不各算各的。
 */
export function resolveDefaultWorkingDir(workspaceId?: string): string {
  return defaultWorkingDirFrom(workspaceId ? readToolsConfig(workspaceId) : undefined)
}

function defaultWorkingDirFrom(toolsConfig: ReturnType<typeof readToolsConfig> | undefined): string {
  return toolsConfig?.workingDir || getConfiguredWorkingDir() || dataPath('workspace')
}
