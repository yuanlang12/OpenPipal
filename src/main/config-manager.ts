/**
 * 运行时配置管理
 * 优先从 ~/.openpipal/config.json 读取模型配置，.env 作为回退
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync, copyFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { randomUUID } from 'crypto'
import { resolveCacheRetentionForModel } from './prompt-cache-fifo'
import { DEFAULT_CLOUD_ALLOWED_SITES, normalizeCloudSite } from '../shared/cloud-site-contract'
import { WHATS_NEW_ID, whatsNewDue } from '../shared/whats-new'
import type { UpdateNoticeState } from '../shared/update-contract'
import {
  normalizeLocalePreference,
  type LocalePreference
} from '../shared/i18n/contract'
import {
  getOpenPipalConfigBackupPath,
  getOpenPipalConfigPath
} from './credential-paths'

const OPENPIPAL_DIR = getDataRoot()
const CONFIG_PATH = getOpenPipalConfigPath()

/**
 * UI 提供的思考档位。'max' 只在 Pi 的档位表明说这个模型有 max 时才出现在菜单里
 * （见 resolveThinkingLevels）——不确定就不给，免得画一个点了没用的档。
 */
export type ThinkingLevelChoice = 'low' | 'medium' | 'high' | 'max'

/** Qwen thinking_budget 的三档 token 上限。档位是 OpenPipal 语义，线上发送的是整数预算。 */
export interface ThinkingBudgets {
  low: number
  medium: number
  high: number
}

/**
 * 官方 Qwen3 混合思考模型的保守默认档位。
 * 服务商或单模型均可覆盖；不直接使用官方几十万 token 的最大值，避免简单任务过度思考。
 */
export const DEFAULT_QWEN_THINKING_BUDGETS: ThinkingBudgets = {
  low: 2_048,
  medium: 8_192,
  high: 32_768
}

export interface ModelConfig {
  provider: string       // openai, deepseek, openrouter, custom
  baseUrl: string
  apiKey: string
  model: string
  /**
   * 模型是否支持 reasoning/thinking。
   * - undefined: 走 Pi 内置模型注册表的 reasoning 字段（默认行为）
   * - true:  即使 Pi 不知道这个 model 也强制开启 thinking（用户手动勾选/自动检测得出）
   * - false: 即使 Pi 知道支持也不开（用户手动取消）
   * 自定义 OpenAI 兼容端点必须靠用户/检测来声明，因为 Pi 兜底模板默认 reasoning=false
   */
  supportsThinking?: boolean
  /**
   * 模型是否支持图片输入（视觉）。
   * - undefined/true: 按多模态处理（历史图片原样发送）
   * - false: 纯文本模型——pi-ai 会把历史图片自动降级为占位文本，避免网关 400
   *   （历史实案：litellm 网关的 qwen3.7-max 文本组收到 image_url 项报
   *    InternalError.Algo.InvalidParameter "Unexpected item type in content"）
   */
  supportsImages?: boolean
  /**
   * 模型上下文窗口（token）。自定义端点的 Pi 模板残留值不可信（8192），
   * 历史压缩阈值用这个；不填按 131072 估。
   */
  contextWindow?: number
  /**
   * custom provider 的上游协议格式。
   * - undefined（默认，等价于 'openai'）：现行为逐字节不变——走 createCustomCompatModel，
   *   即 OpenAI 兼容 completions 协议（POST {baseUrl}/chat/completions）。
   * - 'anthropic'：第三方网关抄 Anthropic Messages 协议（POST {baseUrl}/v1/messages，
   *   头带 x-api-key + anthropic-version）——走 createCustomAnthropicModel。
   *   baseUrl 填「根地址」，不带 /v1（SDK 内部固定拼 /v1/messages，比照官方模板
   *   baseUrl='https://api.anthropic.com' 核实）。
   * - 'openai-responses'：第三方网关抄 OpenAI Responses API 协议（POST {baseUrl}/responses，
   *   即完整端点形状是 {根地址}/v1/responses）——走 createCustomResponsesModel。baseUrl 填法
   *   与默认 'openai' completions 分支一致：带 /v1（官方模板 baseUrl='https://api.openai.com/v1'，
   *   OpenAI SDK 内部只拼 '/responses'，/v1 必须留在 baseUrl 里）。
   * 只对 provider === 'custom' 生效；官方 'openai'/'anthropic' provider 不读这个字段。
   */
  apiFormat?: 'openai' | 'anthropic' | 'openai-responses'
  /**
   * OpenAI Chat Completions 兼容端点的思考参数方言。
   * 传输层仍是 /chat/completions；这里只决定“如何开关思考”：
   * - auto：按 provider/model 自动识别（GLM→zai，DeepSeek→deepseek，Qwen→qwen）
   * - zai：thinking:{type:'enabled'|'disabled'} + tool_stream（GLM 5.x）
   * - qwen：enable_thinking:boolean
   * - deepseek：thinking:{type:...} + reasoning_effort
   * - openai：reasoning_effort
   */
  thinkingFormat?: 'auto' | 'openai' | 'qwen' | 'deepseek' | 'zai'
  /**
   * Qwen thinking_budget 档位。
   * - undefined：继承服务商默认；没有默认时仅对官方 Model Studio 的 Qwen3 自动启用保守档位
   * - null：该服务商+模型明确只支持开关，不发送 thinking_budget
   * - object：该服务商+模型自己的低/中/高 token 上限
   */
  thinkingBudgets?: ThinkingBudgets | null
  /**
   * 可选的模型级系统提示词补丁。共同提示词仍是唯一主体；只有评测证明某个
   * 服务商+模型组合确有稳定行为差异时才填写。切换模型时按解析后的 preset 注入，
   * 未配置即零字节，不靠模型名自动猜测。
   */
  systemPromptAdapter?: string
}

export interface ModelPreset {
  id: string
  name: string           // 显示名，如 "Qwen 3.6 Plus (302.AI)"
  /**
   * 所属服务商实体（configVersion 2 起）。存在时连接字段（provider/baseUrl/apiKey/apiFormat）
   * 以服务商实体为准（resolvePresetConfig 合并）；config 里的同名字段是迁移遗留缓存，
   * 仅在 providerId 悬空（服务商被删）时兜底。模型级字段永远住 config。
   */
  providerId?: string
  config: ModelConfig
}

/**
 * 服务商实体（configVersion 2）：连接信息的唯一事实源。
 * 一个服务商可挂多个模型预设——换 key/换网关改这里一处生效。
 */
export interface ModelProvider {
  id: string
  /** 显示名：custom → baseUrl 域名；内置 → '内置服务'（红线：不暴露内置连接信息） */
  name: string
  /** 协议模板选择（与 ModelConfig.provider 同域） */
  provider: string
  baseUrl: string
  apiKey: string
  apiFormat?: 'openai' | 'anthropic' | 'openai-responses'
  /** 该服务商的默认思考方言；模型显式选择非 auto 时优先。 */
  thinkingFormat?: 'openai' | 'qwen' | 'deepseek' | 'zai'
  /** 该服务商下 Qwen 模型的默认预算；null 表示该网关仅支持思考开关。 */
  thinkingBudgets?: ThinkingBudgets | null
  /** .env 内置服务：Settings 不展示连接字段与模型名、不可编辑/删除（CLAUDE.md 红线） */
  builtin?: boolean
}

/**
 * 搜索服务配置（web_search 工具的取 key 路径）。
 * v1 服务商固定 Tavily —— 端点在 web-search.ts 里写死，这里只承载凭证。
 */
export interface SearchConfig {
  provider: 'tavily'
  apiKey: string
}

/**
 * 云电脑服务配置（AI 在云端带桌面的电脑上干活）。
 * v1 服务商只有 E2B；没有内置 key —— 用户不填就是没配，不做回退。
 */
export interface CloudComputerConfig {
  provider: 'e2b'
  apiKey: string
  /** 没活干多少分钟后自动休眠；缺省 10。只收 CLOUD_COMPUTER_IDLE_MINUTES 里的档位 */
  idleMinutes?: number
  /** 云电脑能上哪些网站：limited = 只上 allowedSites 里的（缺省）；open = 不限制 */
  network?: CloudComputerNetwork
  /** limited 时能上的网站；没存过 = DEFAULT_CLOUD_ALLOWED_SITES。用户在设置里删过、加过就存整张 */
  allowedSites?: string[]
}

export type CloudComputerNetwork = 'limited' | 'open'
export { DEFAULT_CLOUD_ALLOWED_SITES, normalizeCloudSite }

function normalizeSiteList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const sites = value.map(item => typeof item === 'string' ? normalizeCloudSite(item) : null).filter((s): s is string => !!s)
  return Array.from(new Set(sites))
}

/** 设置页可选的闲置休眠档位。上限 60：E2B 免费档单次最长只能开 1 小时 */
export const CLOUD_COMPUTER_IDLE_MINUTES = [5, 10, 15, 30, 60] as const
export const DEFAULT_CLOUD_COMPUTER_IDLE_MINUTES = 10

function normalizeIdleMinutes(value: unknown): number {
  return CLOUD_COMPUTER_IDLE_MINUTES.includes(value as never) ? value as number : DEFAULT_CLOUD_COMPUTER_IDLE_MINUTES
}

export interface VoiceConfig {
  /** openai (兼容 302.ai) | azure */
  provider: string
  /** OpenAI: wss endpoint base, e.g. https://api.302.ai/v1/realtime
   *  Azure:  resource base, e.g. https://<resource>.openai.azure.com (可省 /openai/realtime)
   */
  baseUrl: string
  apiKey: string
  /** OpenAI 路径下作为 URL 查询参数；Azure 路径下若未配 deployment 则作为 fallback */
  model: string
  /** Azure 部署名（用户在 portal 给部署起的别名） */
  deployment?: string
  /** Azure api-version */
  apiVersion?: string
  /** 语音风格：alloy/echo/shimmer/ash/coral/sage/verse/ballad/marin/cedar */
  voice?: string
  /** 豆包同传专用:Resource-Id(固定 volc.service_type.10053)。OpenAI/Azure 路径不用。 */
  resourceId?: string
  /** 同传源语言(如 'en')。仅 interpreter + 豆包路径用,单向首版。 */
  sourceLanguage?: string
  /** 同传目标语言(如 'zh')。s2s 时必须是 zh/en。 */
  targetLanguage?: string
}

export interface OpenPipalConfig {
  role?: string
  /** 界面语言：system 跟随操作系统；缺失或非法旧值按 system 处理。 */
  localePreference?: LocalePreference
  /** 应用跟随总开关：缺失（旧配置）默认开启。每应用 disabledApps 状态独立保留。 */
  appFollowingEnabled?: boolean
  disabledApps?: string[]
  detectedApps?: string[]
  /** detectedApps 的键 → 显示名；只有两者不同（Windows：exe 名 vs 版本信息里的名字）才有条目 */
  detectedAppLabels?: Record<string, string>
  modelConfig?: ModelConfig
  modelPresets?: ModelPreset[]     // 已保存的模型预设列表
  modelProviders?: ModelProvider[] // 服务商实体列表（configVersion 2 起）
  activePresetId?: string          // 当前激活的预设 ID
  /** 配置结构版本。缺省=1（预设自含连接信息）；2=服务商实体化。loadConfig 惰性迁移。 */
  configVersion?: number
  autoMemoryEnabled?: boolean      // 自动记忆提取（默认 true）
  lastExportDir?: string           // 产物导出目录（默认 ~/Downloads；用户在导出弹窗改过就记住）
  searchConfig?: SearchConfig      // web_search 的搜索服务配置（缺省回退 .env 内置 key）
  cloudComputerConfig?: CloudComputerConfig // 云电脑服务配置（无内置回退）
  voiceConfig?: VoiceConfig        // P2: 语音通话服务配置
  voiceConfigDoubao?: VoiceConfig  // 豆包同声传译2.0:仅 interpreter 角色语音走它(与 voiceConfig 并存,不互踩)
  /**
   * 窗口置顶模式:
   * - false / 未设置(默认): 普通窗口层级,可被其它 app 盖住,也能自由截图
   * - true: screen-saver 层级,覆盖全屏应用(适合 ClassIn 侧挂等场景)
   * 用户可在 Settings → 通用 里切换,tray 菜单也有快捷开关
   */
  alwaysOnTop?: boolean
  /**
   * Phase 6d 悬浮球模式开关:
   * - true / 未设置(默认): 前台应用全屏时主窗口自动缩成 72×72 球（OrbView）
   * - false: 禁用此自动行为,主窗口保持原 dock 大小,UI 正常
   * 关闭后 Phase 6d 的 STT/Presenter 等基于 orb 的能力仍然存在,只是不再自动触发显示。
   */
  orbModeEnabled?: boolean
  /**
   * 冷启动引导完成标记。
   * 首次启动 / 字段缺失时,UI 渲染 OnboardingOverlay 引导用户配模型+授屏录权限;
   * 用户点完成或跳过,写入 true,后续启动不再弹出。
   */
  onboardingCompleted?: boolean
  /** 看过的那一批「这次更新了什么」（shared/whats-new.ts 的 WHATS_NEW_ID）；和当前这批不一样就摆一次 */
  whatsNewSeen?: string
  /** 「有新版本」提醒的状态：自动检查开没开、上次查的时间、查到的版本、看过的版本（shared/update-contract.ts） */
  updateNotice?: UpdateNoticeState
}

// 预设服务商
/** 目录里的一个模型：给设置页做选择器用，字段都是 Pi 目录里现成的 */
export interface CatalogModelEntry {
  id: string
  name?: string
  reasoning?: boolean
  image?: boolean
  contextWindow?: number
}

export interface CatalogProviderEntry {
  name: string
  baseUrl: string
  /** Pi 目录里这家用的协议（model.api）。apiFormat 只在 provider==='custom' 时有值，
      目录服务商的协议得从这里取——否则 anthropic 一家会被当成 OpenAI 兼容去打。 */
  api?: string
  models: CatalogModelEntry[]
}

/**
 * 设置页选择器选不了的协议：这两类不是"填个 key 就能用"，需要 AWS/GCP 整套凭证。
 * 不进选择器不等于不支持——buildModelFromConfig 那条路不受影响。
 */
const CATALOG_EXCLUDED_APIS = new Set(['bedrock-converse-stream', 'google-vertex'])

/** 排在前面的常用服务商。其余按字母序跟在后面——1000+ 个模型不能指望用户翻。 */
const CATALOG_FEATURED_ORDER = [
  'openai', 'anthropic', 'google', 'deepseek', 'openrouter', 'zai',
  'moonshotai', 'qwen-token-plan', 'qwen-token-plan-cn', 'xai', 'groq', 'mistral'
]

/**
 * Pi 目录之外我们历史上提供过的服务商。Pi 不认识它们（没有条目可认领），
 * 选中后仍走自定义兼容路径；留在这里只是别让老用户的选项凭空消失。
 */
const CATALOG_EXTRA_PROVIDERS: Record<string, CatalogProviderEntry> = {
  siliconflow: {
    name: 'SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: [
      { id: 'Qwen/Qwen2.5-72B-Instruct' },
      { id: 'deepseek-ai/DeepSeek-V3' }
    ]
  }
}

let providerCatalog: Record<string, CatalogProviderEntry> | null = null

/**
 * 服务商 + 模型目录 —— 直接来自 Pi，不再手抄。
 *
 * 从前这里是一张 5 条的硬编码表（每家 2-4 个模型名），而 Pi 的目录有 39 个 provider、
 * 1200+ 个模型，且每条都带协议/地址/上下文/能力位。手抄表的代价不只是少：用户想用的模型
 * 不在表里就只能走"自定义"，于是协议和能力位全靠他自己猜、猜错了才在报错里发现。
 *
 * 过滤规则全部有依据，不靠拍脑袋：
 *  · 协议我们跑不了的（bedrock / vertex：要整套云凭证，不是一个 key）
 *  · 没有 baseUrl 的（Azure：地址是每个租户自己的资源名，目录给不出）
 *  · baseUrl 里带 {占位符} 的（Cloudflare AI Gateway：要账号/网关 id）
 *  · provider 没声明 apiKey 鉴权的（openai-codex 只有 OAuth，填 key 也用不了）
 */
export function getProviders(): Record<string, CatalogProviderEntry> {
  if (providerCatalog) return providerCatalog

  const catalog: Record<string, CatalogProviderEntry> = {}
  try {
    const authById = new Map<string, { apiKey?: unknown; name?: string }>()
    for (const provider of builtinProviders()) {
      authById.set(provider.id, { apiKey: (provider as any).auth?.apiKey, name: provider.name })
    }

    for (const providerId of piGetProviders() as unknown as string[]) {
      const meta = authById.get(providerId)
      if (meta && !meta.apiKey) continue

      const models: CatalogModelEntry[] = []
      let baseUrl = ''
      let api = ''
      for (const model of piGetModels(providerId as any) as any[]) {
        if (!model?.id || !model.baseUrl) continue
        if (CATALOG_EXCLUDED_APIS.has(model.api)) continue
        if (/[{}]/.test(model.baseUrl)) continue
        if (!baseUrl) baseUrl = model.baseUrl
        if (!api) api = model.api
        models.push({
          id: model.id,
          name: model.name,
          reasoning: !!model.reasoning,
          image: Array.isArray(model.input) ? model.input.includes('image') : undefined,
          contextWindow: model.contextWindow
        })
      }
      if (models.length === 0) continue
      catalog[providerId] = { name: meta?.name || providerId, baseUrl, api, models }
    }
  } catch (err: any) {
    console.warn('[Config] 读取 Pi 模型目录失败，服务商选择器只剩历史条目:', err?.message)
  }

  const ordered: Record<string, CatalogProviderEntry> = {}
  const rest = Object.keys(catalog).filter((id) => !CATALOG_FEATURED_ORDER.includes(id)).sort()
  for (const id of [...CATALOG_FEATURED_ORDER.filter((id) => catalog[id]), ...rest]) {
    ordered[id] = catalog[id]
  }
  for (const [id, entry] of Object.entries(CATALOG_EXTRA_PROVIDERS)) {
    if (!ordered[id]) ordered[id] = entry
  }

  providerCatalog = ordered
  return ordered
}

function ensureDir(): void {
  if (!existsSync(OPENPIPAL_DIR)) {
    mkdirSync(OPENPIPAL_DIR, { recursive: true })
  }
}

export function loadConfig(): OpenPipalConfig {
  try {
    if (existsSync(CONFIG_PATH)) {
      const config: OpenPipalConfig = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
      // 惰性 schema 迁移（v1→v2 服务商实体化）。configVersion 守卫让绝大多数调用零开销；
      // 首次迁移前留 .bak（本文件此前从无备份先例，动 schema 必须补上）。
      if (needsProviderMigration(config)) {
        try {
          writeFileSync(getOpenPipalConfigBackupPath(), JSON.stringify(config, null, 2))
        } catch { /* 备份失败不阻断迁移 */ }
        const migrated = migrateToProviderEntities(config)
        saveConfig(migrated)
        console.log(`[Config] schema v1→v2：${migrated.modelProviders?.length || 0} 个服务商实体，${migrated.modelPresets?.length || 0} 条预设已挂接`)
        return migrated
      }
      return config
    }
  } catch (err: any) {
    // 读不出来（多半是坏 JSON）时下面按空配置继续——而每个 setter 都是 读→改→存，下一次保存就会把
    // 这份文件盖成只剩一个字段。盖之前留一份原件，模型预设和 key 还救得回来。
    const corruptCopy = `${CONFIG_PATH}.corrupt`
    try {
      if (existsSync(CONFIG_PATH) && !existsSync(corruptCopy)) {
        copyFileSync(CONFIG_PATH, corruptCopy)
        console.error(`[Config] config.json 读取失败，原件已留在 ${corruptCopy}:`, err?.message)
      }
    } catch { /* 留底失败不阻断启动 */ }
  }
  return {}
}

/** 先写临时文件再改名：写到一半崩溃时原文件保持完整，不会留下半截 JSON。 */
function writeConfigFile(config: unknown): void {
  ensureDir()
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`
  const mode = existsSync(CONFIG_PATH) ? statSync(CONFIG_PATH).mode & 0o777 : undefined
  writeFileSync(tmp, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode })
  renameSync(tmp, CONFIG_PATH)
}

export function saveConfig(config: OpenPipalConfig): void {
  writeConfigFile(config)
}

// ---- 服务商实体化（configVersion 2）----

function needsProviderMigration(config: OpenPipalConfig): boolean {
  if ((config.configVersion || 1) >= 2) return false
  // 空配置/无预设也升版本号，避免每次 loadConfig 重复判定
  return true
}

function hostnameOf(baseUrl: string): string {
  try { return new URL(baseUrl).hostname } catch { return baseUrl }
}

function providerDisplayName(mc: { provider: string; baseUrl?: string }): string {
  return mc.provider === 'custom' ? hostnameOf(mc.baseUrl || '') : mc.provider
}

/**
 * 服务商实体的身份 = 它自己拥有的那组连接字段（provider/baseUrl/apiKey/apiFormat）。
 * 只比 (baseUrl, apiKey) 会漏掉方言：用户只改"接口格式"时找回的还是旧实体，
 * 而 resolvePresetConfig 又用实体的 apiFormat 覆盖预设——刚改的方言原地失效。
 * 同网关不同 key 视为不同租户，不合并（同理不同方言 = 不同实体）。
 */
function sameProviderConnection(p: ModelProvider, mc: ModelConfig): boolean {
  return p.provider === mc.provider
    && p.baseUrl === mc.baseUrl
    && p.apiKey === mc.apiKey
    && (p.apiFormat || undefined) === (mc.apiFormat || undefined)
}

/**
 * 在 config.modelProviders 里按整组连接字段找同源服务商，没有则创建。返回服务商 id。
 */
function findOrCreateProvider(
  config: OpenPipalConfig,
  mc: ModelConfig,
  opts?: { builtin?: boolean }
): string {
  if (!config.modelProviders) config.modelProviders = []
  const found = config.modelProviders.find(p => sameProviderConnection(p, mc))
  if (found) return found.id
  const id = `prov_${Date.now()}_${config.modelProviders.length}`
  config.modelProviders.push({
    id,
    name: opts?.builtin ? '内置服务' : providerDisplayName(mc),
    provider: mc.provider,
    baseUrl: mc.baseUrl,
    apiKey: mc.apiKey,
    ...(mc.apiFormat ? { apiFormat: mc.apiFormat } : {}),
    ...(opts?.builtin ? { builtin: true } : {})
  })
  return id
}

/**
 * v1→v2 迁移：为每条预设按 (baseUrl, apiKey) 找/建服务商实体并挂 providerId。
 * 预设 config 里的连接字段原样保留（providerId 悬空时的兜底 + 回滚零损失）；
 * modelConfig（当前激活快照）保持扁平不动。幂等：已挂 providerId 的预设跳过。
 */
export function migrateToProviderEntities(config: OpenPipalConfig): OpenPipalConfig {
  const next: OpenPipalConfig = { ...config, configVersion: 2 }
  next.modelPresets = (config.modelPresets || []).map(p => ({ ...p }))
  next.modelProviders = (config.modelProviders || []).map(p => ({ ...p }))
  for (const preset of next.modelPresets) {
    if (preset.providerId) continue
    if (!preset.config?.baseUrl) continue
    const builtin = preset.name.includes('内置')
    preset.providerId = findOrCreateProvider(next, preset.config, { builtin })
  }
  return next
}

/**
 * 预设的解析视图：providerId 命中 → 服务商实体的连接字段覆盖预设缓存（换 key 一处生效），
 * 模型级字段一律取预设自身；悬空 → 预设缓存兜底（迁移前行为）。
 */
export function resolvePresetConfig(preset: ModelPreset, config?: OpenPipalConfig): ModelConfig {
  const cfg = config || loadConfig()
  const provider = preset.providerId
    ? (cfg.modelProviders || []).find(p => p.id === preset.providerId)
    : undefined
  if (!provider) return preset.config
  const modelThinkingFormat = preset.config.thinkingFormat
  const effectiveThinkingFormat = modelThinkingFormat && modelThinkingFormat !== 'auto'
    ? modelThinkingFormat
    : (provider.thinkingFormat || modelThinkingFormat)
  const modelOwnsBudgets = Object.prototype.hasOwnProperty.call(preset.config, 'thinkingBudgets')
  const effectiveThinkingBudgets = modelOwnsBudgets
    ? preset.config.thinkingBudgets
    : provider.thinkingBudgets
  return {
    ...preset.config,
    provider: provider.provider as ModelConfig['provider'],
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.apiFormat ? { apiFormat: provider.apiFormat } : { apiFormat: preset.config.apiFormat }),
    ...(effectiveThinkingFormat ? { thinkingFormat: effectiveThinkingFormat } : {}),
    ...(effectiveThinkingBudgets !== undefined ? { thinkingBudgets: effectiveThinkingBudgets } : {})
  }
}

/** 产物导出目录：用户上次选的目录（仍存在才算数）→ 否则 ~/Downloads */
export function getExportDir(): string {
  const saved = loadConfig().lastExportDir
  if (saved && existsSync(saved)) return saved
  return join(homedir(), 'Downloads')
}

export function setExportDir(dir: string): void {
  const config = loadConfig()
  config.lastExportDir = dir
  saveConfig(config)
}

/** 冷启动引导状态:用户走完(或跳过)首次引导后置 true,后续启动不再弹 OnboardingOverlay */
export function getOnboardingCompleted(): boolean {
  return loadConfig().onboardingCompleted === true
}

export function setOnboardingCompleted(value: boolean): void {
  const config = loadConfig()
  config.onboardingCompleted = value
  // 新用户刚看完整套引导，不再接着给他讲「比上一版多了什么」
  if (value) config.whatsNewSeen = WHATS_NEW_ID
  saveConfig(config)
}

/** 装上新版后第一次打开：要不要摆「这次更新了什么」（规则在 shared/whats-new.ts） */
export function isWhatsNewDue(): boolean {
  const config = loadConfig()
  return whatsNewDue({
    onboardingCompleted: config.onboardingCompleted === true,
    seen: config.whatsNewSeen,
    isolated: isIsolatedInstance()
  })
}

/** 测试 / 诊断脚本用隔离数据目录起的实例：没有「上一版」可言，也不该替脚本往外联网 */
export function isIsolatedInstance(): boolean {
  return !!process.env.OPENPIPAL_ISOLATED_HOME?.trim()
}

export function getUpdateNotice(): UpdateNoticeState {
  return loadConfig().updateNotice ?? {}
}

export function setUpdateNotice(state: UpdateNoticeState): void {
  const config = loadConfig()
  config.updateNotice = state
  saveConfig(config)
}

export function markWhatsNewSeen(): void {
  const config = loadConfig()
  if (config.whatsNewSeen === WHATS_NEW_ID) return
  config.whatsNewSeen = WHATS_NEW_ID
  saveConfig(config)
}

/** 界面语言偏好；历史配置缺失或被手工写入非法值时安全回落到 system。 */
export function getLocalePreference(): LocalePreference {
  return normalizeLocalePreference(loadConfig().localePreference)
}

export function setLocalePreference(value: unknown): LocalePreference {
  const preference = normalizeLocalePreference(value)
  const config = loadConfig()
  config.localePreference = preference
  saveConfig(config)
  return preference
}

/**
 * 获取当前生效的模型配置
 * 优先级：config.json > .env > 默认值
 */
export function getEffectiveModelConfig(): ModelConfig {
  const config = loadConfig()
  if (config.modelConfig?.apiKey) {
    return config.modelConfig
  }
  // 从 .env 回退
  return {
    provider: 'custom',
    baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    apiKey: process.env.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || 'gpt-4o'
  }
}

/**
 * 红线：判定生效配置是否在用内置凭证（.env 注入或 builtin 服务商实体的 key）。
 * 以 key 等值判定——要遮蔽的正是这份凭证对应的连接信息与模型名。
 */
/** 标了 builtin 的服务商实体里的 key（团队搬上云端电脑前，传出去的包要和它们逐个比对） */
export function builtinProviderKeys(): string[] {
  return (loadConfig().modelProviders || []).filter(p => p.builtin && p.apiKey).map(p => p.apiKey)
}

export function isBuiltinModelCredential(mc: ModelConfig): boolean {
  if (!mc.apiKey) return false
  if (process.env.OPENAI_API_KEY && mc.apiKey === process.env.OPENAI_API_KEY) return true
  const config = loadConfig()
  return (config.modelProviders || []).some(p => p.builtin && !!p.apiKey && p.apiKey === mc.apiKey)
}

/**
 * 内置服务商名下的模型名。用量流水里记的是真名，按模型归并给界面看之前要拿这份名单换成「内置模型」
 * （红线：内置模型的名字不出主进程）。自己另配的预设恰好同名时也一并算进去——宁可并错，不可露出。
 */
export function builtinModelNames(): Set<string> {
  const config = loadConfig()
  const builtinIds = new Set((config.modelProviders || []).filter(p => p.builtin).map(p => p.id))
  const names = new Set((config.modelPresets || []).filter(p => p.providerId && builtinIds.has(p.providerId)).map(p => p.config.model))
  const effective = getEffectiveModelConfig()
  if (isBuiltinModelCredential(effective)) names.add(effective.model)
  names.delete('')
  return names
}

/**
 * 展示口径的生效模型配置——IPC/HTTP 出口统一走这里：key 恒掩码；
 * 内置凭证时 model/baseUrl 一并遮蔽（红线：内置连接信息与模型名不出主进程）。
 */
export function getEffectiveModelConfigForDisplay(): ModelConfig & { builtin: boolean } {
  const mc = getEffectiveModelConfig()
  const builtin = isBuiltinModelCredential(mc)
  return {
    ...mc,
    apiKey: maskApiKey(mc.apiKey),
    ...(builtin ? { model: '内置模型', baseUrl: '' } : {}),
    builtin
  }
}

/**
 * 保存模型配置
 */
export function saveModelConfig(modelConfig: ModelConfig): void {
  const config = loadConfig()
  config.modelConfig = modelConfig

  // 自动保存为预设（如果同名模型不在预设列表中）
  if (!config.modelPresets) config.modelPresets = []
  const exists = config.modelPresets.some(p => p.config.model === modelConfig.model && p.config.baseUrl === modelConfig.baseUrl)
  if (!exists) {
    const presetName = modelConfig.provider === 'custom'
      ? modelConfig.model
      : `${modelConfig.model} (${modelConfig.provider})`
    const id = `preset_${Date.now()}`
    config.modelPresets.push({ id, name: presetName, providerId: findOrCreateProvider(config, modelConfig), config: modelConfig })
    config.activePresetId = id
  } else {
    const preset = config.modelPresets.find(p => p.config.model === modelConfig.model && p.config.baseUrl === modelConfig.baseUrl)
    if (preset) config.activePresetId = preset.id
  }

  saveConfig(config)
  console.log(`[Config] 模型配置已更新: ${modelConfig.provider} / ${modelConfig.model}`)
}

/**
 * 获取服务商列表
 */
// ─── 搜索服务（web_search）配置 ──────────────────────────────────────────────

/**
 * 获取当前生效的搜索服务配置
 * 优先级：config.json > .env（内置）
 * 每次调用现读 config，用户在设置页保存后下一次搜索即生效，不需重启。
 */
export function getEffectiveSearchConfig(): SearchConfig {
  const config = loadConfig()
  if (config.searchConfig?.apiKey) {
    return { provider: 'tavily', apiKey: config.searchConfig.apiKey }
  }
  return { provider: 'tavily', apiKey: process.env.TAVILY_API_KEY || '' }
}

/** 是否在用内置（.env）搜索凭证——没有用户自配 key 且内置 key 存在。 */
export function isBuiltinSearchCredential(): boolean {
  const config = loadConfig()
  if (config.searchConfig?.apiKey) return false
  return !!process.env.TAVILY_API_KEY
}

/**
 * 展示口径的生效搜索配置——IPC 出口统一走这里：key 恒掩码，
 * 内置凭证打 builtin 标记（红线：内置 key 明文不出主进程）。
 * configured=false 表示用户没配、内置也为空 —— 设置页据此提示"未配置"。
 */
export function getEffectiveSearchConfigForDisplay(): SearchConfig & { builtin: boolean; configured: boolean } {
  const sc = getEffectiveSearchConfig()
  return {
    provider: sc.provider,
    apiKey: maskApiKey(sc.apiKey),
    builtin: isBuiltinSearchCredential(),
    configured: !!sc.apiKey
  }
}

/**
 * 保存搜索服务配置。
 * patch 语义：空 apiKey = 保留原值（设置页只回显掩码，用户不改 key 时提交空串）；
 * 原本也没有值时不写空壳，生效配置继续回退内置。
 */
export function saveSearchConfig(searchConfig: SearchConfig): void {
  const config = loadConfig()
  const apiKey = (searchConfig.apiKey || '').trim() || config.searchConfig?.apiKey || ''
  if (!apiKey) return
  config.searchConfig = { provider: 'tavily', apiKey }
  saveConfig(config)
  console.log('[Config] 搜索服务配置已更新: tavily')
}

/**
 * 清除用户自定义搜索配置，回退到内置
 */
export function clearSearchConfig(): void {
  const config = loadConfig()
  delete config.searchConfig
  saveConfig(config)
  console.log('[Config] 已清除自定义搜索配置，回退到内置')
}

// ─── 云电脑配置 ──────────────────────────────────────────────────────────────

/** 当前云电脑配置；每次现读，设置页保存后下一次使用即生效。 */
export function getCloudComputerConfig(): Required<CloudComputerConfig> {
  const config = loadConfig()
  return {
    provider: 'e2b',
    apiKey: config.cloudComputerConfig?.apiKey || '',
    idleMinutes: normalizeIdleMinutes(config.cloudComputerConfig?.idleMinutes),
    network: config.cloudComputerConfig?.network === 'open' ? 'open' : 'limited',
    allowedSites: normalizeSiteList(config.cloudComputerConfig?.allowedSites) ?? [...DEFAULT_CLOUD_ALLOWED_SITES]
  }
}

/** 展示口径：key 恒掩码，明文不出主进程。 */
export function getCloudComputerConfigForDisplay(): Required<CloudComputerConfig> & { configured: boolean } {
  const cc = getCloudComputerConfig()
  return { ...cc, apiKey: maskApiKey(cc.apiKey), configured: !!cc.apiKey }
}

export type CloudComputerConfigPatch = {
  provider: 'e2b'
  apiKey?: string
  idleMinutes?: number
  network?: CloudComputerNetwork
  allowedSites?: string[]
}

/** key 以外用户调过的几样（休眠档位、上网名单）：删 key 时留着，没调过就不写 */
function cloudComputerPreferences(cc: CloudComputerConfig | undefined): Omit<CloudComputerConfig, 'provider' | 'apiKey'> {
  return {
    ...(cc?.idleMinutes !== undefined ? { idleMinutes: cc.idleMinutes } : {}),
    ...(cc?.network ? { network: cc.network } : {}),
    ...(cc?.allowedSites ? { allowedSites: cc.allowedSites } : {})
  }
}

/**
 * 保存云电脑配置（patch 语义）。空 apiKey = 保留原值；没带的项保留原值。
 * 什么都没有时不写空壳。休眠档位、上网名单都可以先于 key 单独保存。
 */
export function saveCloudComputerConfig(patch: CloudComputerConfigPatch): void {
  const config = loadConfig()
  const existing = config.cloudComputerConfig
  const apiKey = (patch.apiKey || '').trim() || existing?.apiKey || ''
  const preferences = cloudComputerPreferences({
    ...existing,
    provider: 'e2b',
    apiKey,
    ...(patch.idleMinutes !== undefined ? { idleMinutes: normalizeIdleMinutes(patch.idleMinutes) } : {}),
    ...(patch.network === 'open' || patch.network === 'limited' ? { network: patch.network } : {}),
    ...(patch.allowedSites !== undefined ? { allowedSites: normalizeSiteList(patch.allowedSites) ?? [] } : {})
  })
  if (!apiKey && Object.keys(preferences).length === 0) return
  config.cloudComputerConfig = { provider: 'e2b', apiKey, ...preferences }
  saveConfig(config)
  console.log('[Config] 云电脑配置已更新: e2b')
}

/** 删除 key；用户调过的休眠档位、上网名单留着。 */
export function clearCloudComputerConfig(): void {
  const config = loadConfig()
  const preferences = cloudComputerPreferences(config.cloudComputerConfig)
  if (Object.keys(preferences).length > 0) config.cloudComputerConfig = { provider: 'e2b', apiKey: '', ...preferences }
  else delete config.cloudComputerConfig
  saveConfig(config)
  console.log('[Config] 已清除云电脑 key')
}

// ─── Voice (Realtime) 配置 ───────────────────────────────────────────────────

/**
 * 获取当前生效的语音配置
 * 优先级：config.json > .env > 默认值
 */
export function getEffectiveVoiceConfig(): VoiceConfig {
  const config = loadConfig()
  if (config.voiceConfig?.apiKey) {
    return {
      provider: config.voiceConfig.provider || 'openai',
      baseUrl: config.voiceConfig.baseUrl,
      apiKey: config.voiceConfig.apiKey,
      model: config.voiceConfig.model,
      deployment: config.voiceConfig.deployment,
      apiVersion: config.voiceConfig.apiVersion,
      voice: config.voiceConfig.voice || 'alloy'
    }
  }
  return {
    provider: process.env.REALTIME_PROVIDER || 'openai',
    baseUrl: process.env.REALTIME_API_URL || 'https://api.302.ai/v1/realtime',
    apiKey: process.env.REALTIME_API_KEY || '',
    model: process.env.REALTIME_MODEL || 'gpt-4o-realtime-preview-2024-12-17',
    deployment: process.env.REALTIME_DEPLOYMENT || '',
    apiVersion: process.env.REALTIME_API_VERSION || '2025-04-01-preview',
    voice: process.env.REALTIME_VOICE || 'alloy'
  }
}

/**
 * 豆包同声传译2.0 凭证(从 config.voiceConfigDoubao 读)。
 * 未配置 / 无 apiKey → 返回 null(调用方据此回落到普通语音路径)。
 * 默认值:端点 = AST v2,Resource-Id 固定,源/目标语种 en→zh(单向首版,可在 config 覆盖)。
 */
export function getDoubaoVoiceConfig(): VoiceConfig | null {
  const d = loadConfig().voiceConfigDoubao
  if (!d || !d.apiKey) return null
  return {
    provider: 'doubao',
    baseUrl: d.baseUrl || 'wss://openspeech.bytedance.com/api/v4/ast/v2/translate',
    apiKey: d.apiKey,
    model: d.model || '',
    resourceId: d.resourceId || 'volc.service_type.10053',
    sourceLanguage: d.sourceLanguage || 'zh',
    targetLanguage: d.targetLanguage || 'en',
    voice: d.voice
  }
}

/**
 * 保存语音配置
 */
export function saveVoiceConfig(voiceConfig: VoiceConfig): void {
  const config = loadConfig()
  config.voiceConfig = voiceConfig
  saveConfig(config)
  console.log(`[Config] 语音配置已更新: ${voiceConfig.provider} / ${voiceConfig.model || voiceConfig.deployment}`)
}

/**
 * 同传(interpreter)目标语言设置。源固定 'auto'(豆包自动识别),只改目标。
 * 仅在已配豆包凭证(voiceConfigDoubao 存在)时生效;否则 no-op。
 */
export function setInterpretTargetLanguage(target: string): void {
  const config = loadConfig()
  if (!config.voiceConfigDoubao) return
  // s2s 不支持 source='auto'(豆包报 "speak: not found")。源取目标的互补语(zh↔en),
  // 即"译成英语"=中→英、"译成中文"=英→中,单控件实现双向。
  const source = target === 'zh' ? 'en' : 'zh'
  config.voiceConfigDoubao = { ...config.voiceConfigDoubao, sourceLanguage: source, targetLanguage: target }
  saveConfig(config)
  console.log(`[Config] 同传 ${source}→${target}`)
}

function nonApiResponseMessage(baseUrl: string): string {
  return `网关返回了网页而非 API 响应：baseUrl 可能缺 /v1（当前：${baseUrl}）`
}

/**
 * 网关错误文本友好化（纯函数，可单测）。
 * HTML 首页（SPA catch-all）是最阴险的假成功：HTTP 200 但不是 API 响应，
 * 最常见根因是 baseUrl 缺 /v1。其余错误原样透传网关文本（含状态码/message），
 * 不吞、不泛化成"连接失败"。
 */
export function friendlyProviderError(raw: string, baseUrl: string): string {
  const text = raw && raw.trim() ? raw : '连接失败'
  if (/<!doctype|<html/i.test(text)) {
    return nonApiResponseMessage(baseUrl)
  }
  return text
}

/**
 * baseUrl 结尾（忽略尾部斜杠、大小写）是否需要补 /v1。
 * 已经以 /v1 结尾（含 /compatible-mode/v1 这类前缀在中间的形态）→ false，不重试。
 * 纯函数，可单测。
 */
export function shouldRetryWithV1(baseUrl: string): boolean {
  const trimmed = (baseUrl || '').trim().replace(/\/+$/, '')
  return !/\/v1$/i.test(trimmed)
}

/**
 * 去尾斜杠后追加 /v1。纯函数，可单测。
 */
export function appendV1(baseUrl: string): string {
  return (baseUrl || '').trim().replace(/\/+$/, '') + '/v1'
}

export type ResolvedThinkingFormat = 'openai' | 'qwen' | 'deepseek' | 'zai'

/**
 * Pi 目录条目自己声明的思考方言。
 *
 * Pi 判方言只看 provider / baseUrl（`openai-completions.js` 的 detectCompat），**从不看模型名**。
 * 同一个 glm-5.3：Z.AI 直连是 zai 方言，opencode go 中继（opencode.ai/zen/go/v1）上就是标准
 * openai 方言——目录里 opencode-go/glm-5.3 的 compat 既没有 thinkingFormat 也没有 zaiToolStream。
 * Pi 自己处理的别名方言（together / ant-ling / openrouter…）一律归到 'openai'：那几条 Pi 会在
 * 自己的分支里拼字段，我们的适配器不该再插手。
 */
function piCompatThinkingFormat(model: Model<any>): ResolvedThinkingFormat {
  const declared = (model as any).compat?.thinkingFormat
  if (declared === 'zai' || declared === 'qwen' || declared === 'deepseek') return declared
  if (declared) return 'openai'
  const provider = (model as any).provider || ''
  const baseUrl = (model as any).baseUrl || ''
  if (provider === 'zai' || provider === 'zai-coding-cn'
    || baseUrl.includes('api.z.ai') || baseUrl.includes('open.bigmodel.cn')) return 'zai'
  if (provider === 'deepseek' || baseUrl.includes('deepseek.com')) return 'deepseek'
  return 'openai'
}

/**
 * 解析 OpenAI Chat Completions 端点使用的思考参数方言。
 * 顺序：用户显式配置 > Pi 目录条目自己的声明 > 模型族识别 > 标准 OpenAI 方言。
 */
export function resolveThinkingFormat(mc: ModelConfig): ResolvedThinkingFormat {
  if (mc.thinkingFormat && mc.thinkingFormat !== 'auto') return mc.thinkingFormat

  // Pi 认领得下的条目：方言以 Pi 为准，不再看模型名。
  // 2026-08-21 实证：glm-5.3 走 opencode go 订阅时 Pi 目录说它是标准 openai 方言 +
  // reasoning_effort low/high/max，而下面的名字规则判成 zai，于是我们往中继上发 Z.AI 私有的
  // thinking 对象和 tool_stream，真正的档位字段一个都没发——服务端按默认 max 想，一轮几分钟。
  // 名字规则只留给 Pi 不认识的端点：那里本来就没有别的证据可用。
  const claimed = piCatalogModelFor(mc)
  if (claimed) return piCompatThinkingFormat(claimed)

  const model = (mc.model || '').trim()
  // OpenRouter 自己封装 reasoning 参数；即使 model id 是 z-ai/glm-* 也不能发 Z.AI 直连方言。
  if (mc.provider === 'openrouter') return 'openai'
  if (mc.provider === 'qwen-token-plan' || mc.provider === 'qwen-token-plan-cn') return 'qwen'
  if (mc.provider === 'zai' || /^(?:z-ai\/|zai\/)?glm(?:[-_.]|$)/i.test(model)) return 'zai'
  if (mc.provider === 'deepseek' || /deepseek/i.test(model)) return 'deepseek'
  if (/qwen/i.test(model)) return 'qwen'
  // grok 系（xAI 直连或经网关）：标准 reasoning_effort 方言。**必须在下面的兜底之前**——
  // 2026-08-15 真机：grok-4.6 经第三方网关被兜底判成 qwen，于是关思考时发出 qwen 的
  // enable_thinking:false（pi-ai openai-completions.js:576），网关回
  // "[1210] This model always engages in thinking and cannot be disabled"。
  // grok-4 系强制思考，"关"这个状态本身不合法；openai 方言在关思考时是**不发字段**（同文件 473），
  // 正好对上。
  if (mc.provider === 'xai' || /(^|[-_/])grok/i.test(model)) return 'openai'

  // 认不出来时发标准 OpenAI 方言（reasoning_effort），不再猜 qwen。
  // 曾经的兜底是 'qwen'（历史兼容：OpenPipal 早期只接过 qwen 兼容端点）。它有两个坏处：
  //   · 猜错的代价是硬 400（qwen 专有字段打到非 qwen 网关），而不是降级
  //   · qwen 端点其实已被上面的 /qwen/i 命中，落到这里的本来就是"没有任何证据说它是 qwen"
  // "OpenAI 兼容端点默认说 OpenAI 方言"是这一层唯一站得住的默认。真是 qwen 又用了不含 qwen
  // 字样的模型 id，在设置里把思考格式显式选成 qwen 即可（thinkingFormat 是可配项，auto 只是默认）。
  return 'openai'
}

function usesOpenAICompletions(mc: ModelConfig): boolean {
  if (mc.provider === 'custom') return !mc.apiFormat || mc.apiFormat === 'openai'
  return mc.provider !== 'openai' && mc.provider !== 'anthropic'
}

/** GLM 版本号解析的唯一维护处（下面两个判定共用；`z-ai/`、`zai/` 前缀与后缀变体都要认） */
function glmVersion(model: string | undefined): { major: number; minor: number } | null {
  const m = /^(?:z-ai\/|zai\/)?glm-(\d+)(?:\.(\d+))?(?:$|[-_.])/i.exec((model || '').trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2] ?? 0) }
}

/**
 * zai 方言里这个 GLM 吃不吃 reasoning_effort（payload 适配 / zai 模板 / 档位能力推导三处共用）。
 * 5.2 起支持：2026-07-28 网关实测 low/medium/high 全部 200；5.3 更是只剩档位这一个旋钮
 * （官方文档 docs.z.ai/guides/llm/glm-5.3）。写死 "5.2" 会把之后每个新版本都关在门外——
 * 2026-08-21 的 glm-5.3 就是这么丢掉档位的。
 */
export function supportsZaiReasoningEffort(model: string | undefined): boolean {
  const v = glmVersion(model)
  return !!v && (v.major > 5 || (v.major === 5 && v.minor >= 2))
}

/**
 * GLM-5.3 起思考**关不掉**。官方文档（docs.z.ai/guides/llm/glm-5.3）写明 "Disabling reasoning is
 * no longer supported"：深浅只由 reasoning_effort 的 low / high / max 决定、默认 max，从 5.2 迁移
 * 必须把 thinking.type 的 disabled 改成 enabled 并带上 reasoning_effort，否则请求直接失败。
 * 这一位用来给合成条目补出"off 不可用"的档位表，让"关思考"落到最低档而不是发一个会被拒的字段。
 * 【日落条件】Pi 的 zai/glm-5.3 条目补上 thinkingLevelMap 后，这里可以只留 supportsZaiReasoningEffort。
 */
export function zaiThinkingAlwaysOn(model: string | undefined): boolean {
  const v = glmVersion(model)
  return !!v && (v.major > 5 || (v.major === 5 && v.minor >= 3))
}

/** 思考关不掉的 GLM（5.3+）在 Pi 档位表里的机器可读表达：off 为 null，深浅只有 low/high/max。 */
const GLM_ALWAYS_THINKING_LEVEL_MAP = {
  off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max'
} as const

/**
 * 该模型是否支持思考"档位"（low/medium/high），供输入框决定显示档位菜单还是纯开关。
 * 按方言协议推导（能力位体系口径：确定支持才亮，不确定不显示）：
 * - openai / deepseek 方言：原生 reasoning_effort 字段
 * - zai 方言且 GLM 5.2：payload 适配器注入 reasoning_effort（2026-07-28 网关实测
 *   low/medium/high 全部 200；且缺省不发= 不思考，开思考必须带档位）
 * - anthropic 协议：pi 把 thinkingLevel 映射成 effort / budget_tokens
 * - qwen 方言：Token Plan Qwen3.8 使用 Pi 原生 effort 映射；Qwen3.7 则仅在
 *   服务商/模型明确支持 thinking_budget 时显示档位
 */
export function supportsEffortDial(mc: ModelConfig): boolean {
  if (!mc.supportsThinking) return false

  // 先问 Pi。它的目录里写着这个模型到底有哪几档（thinkingLevelMap 判 null 的会被
  // getSupportedThinkingLevels 过滤掉），而下面那串方言推导是我们自己的旁证推理。
  // 两个神谕并存就会打架：2026-08-15 那次"关思考报错 + 设置里没有思考深度"就是两边同时答错。
  // 有 Pi 的条目就以 Pi 为准；合成条目（Pi 不认识的端点/模型）才轮到方言推导——
  // 那时 Pi 手里也只有我们喂给它的模板，问它等于问自己。
  const catalogModel = piCatalogModelFor(mc)
  if (catalogModel && piDrivesEffortField(catalogModel)) {
    return getSupportedThinkingLevels(catalogModel).filter((level) => level !== 'off').length > 1
  }

  if (mc.provider === 'custom' && mc.apiFormat === 'anthropic') return true
  // 自定义 Responses 端点：档位字段是 Pi 自己生成的（reasoning.effort / configuration_update），
  // 模型对象借的是目录里同名模型的档位表（见 createCustomResponsesModel），问它就是正确答案。
  // 漏了这一条时 custom + openai-responses 掉进下面的 completions 判定、一律答"没有档位"：
  // 桌面输入框只剩开关，ACP 传 high 也照发 low（2026-11-16 外部应用 gpt-6.1-terra 实案）。
  if (mc.provider === 'custom' && mc.apiFormat === 'openai-responses') {
    try {
      return getSupportedThinkingLevels(buildModelFromConfig(mc)).filter((level) => level !== 'off').length > 1
    } catch {
      return false
    }
  }
  if (mc.provider === 'anthropic' || mc.provider === 'openai') return true
  if (!usesOpenAICompletions(mc)) return false
  const format = resolveThinkingFormat(mc)
  if (format === 'openai' || format === 'deepseek') return true
  if (format === 'zai') return supportsZaiReasoningEffort(mc.model)
  if (format === 'qwen') return resolveQwenThinkingControl(mc) !== 'toggle'
  return false
}

/**
 * 档位这件事，是不是真的由 Pi 生成字段？
 *
 * 只有此时 Pi 的 thinkingLevelMap 才是对"有哪几档"这个问题的回答。Qwen3.7 那条路的档位是
 * 我们在 adaptModelRequestPayload 里注入的 thinking_budget——Pi 的档位表讲的是
 * reasoning_effort，两回事，问它等于答非所问（实测：会把"纯开关"的第三方 Qwen 网关误判成有档位）。
 */
function piDrivesEffortField(model: Model<any>): boolean {
  if ((model as any).api !== 'openai-completions') return true          // anthropic / responses / google：pi 自己映射档位
  const declared = (model as any).compat?.supportsReasoningEffort
  if (declared !== undefined) return !!declared
  // 目录条目没写这一位时，Pi 运行时会用 detectCompat 兜底（openai-completions.js:1253 的
  // `model.compat.x ?? detected.x`）——所以"字段缺席"不等于"不支持"。读原始字段会把这类条目
  // 误判成没有档位：2026-08-21 实证，opencode-go/glm-5.3 的 JSON 就没写这一位，
  // 于是档位菜单一直不出现，而 Pi 其实一直准备好发 reasoning_effort。
  return piDetectsReasoningEffort(model)
}

/**
 * Pi detectCompat 里 supportsReasoningEffort 的否定名单（openai-completions.js:1204），按
 * provider / baseUrl 逐条对齐。只在目录条目自己没写这一位时才问它。
 */
function piDetectsReasoningEffort(model: Model<any>): boolean {
  const provider = (model as any).provider || ''
  const baseUrl = (model as any).baseUrl || ''
  const excluded = provider === 'xai' || baseUrl.includes('api.x.ai')
    || provider === 'zai' || provider === 'zai-coding-cn'
    || baseUrl.includes('api.z.ai') || baseUrl.includes('open.bigmodel.cn')
    || provider === 'moonshotai' || provider === 'moonshotai-cn' || baseUrl.includes('api.moonshot.')
    || provider === 'together' || baseUrl.includes('api.together.ai') || baseUrl.includes('api.together.xyz')
    || provider === 'cloudflare-ai-gateway' || baseUrl.includes('gateway.ai.cloudflare.com')
    || provider === 'nvidia' || baseUrl.includes('integrate.api.nvidia.com')
    || provider === 'ant-ling' || baseUrl.includes('api.ant-ling.com')
  return !excluded
}

/**
 * "关思考"这个状态在这个模型上到底怎么表达。
 *
 * Pi 的档位表里 `off === null` 就是"思考关不掉"的机器可读表达（GLM-5.3、grok-4 系都是这样）。
 * 这时候把 UI 的关原样发出去有两种坏结果：zai 方言会发 thinking:{type:'disabled'}，被服务端
 * 直接拒；openai 方言则是一个字段都不发，服务端按**默认档**（GLM-5.3 是 max）猛想一通——
 * 用户明明想省，结果拿到最贵最慢的那一档。所以关不掉时落到最低可用档，由 Pi 的 clamp 来选。
 */
/** UI 菜单里档位的固定顺序；实际给哪几档由 resolveThinkingLevels 按 Pi 的档位表筛。 */
const UI_THINKING_LEVELS: readonly ThinkingLevelChoice[] = ['low', 'medium', 'high', 'max']

/**
 * 这个模型真正有哪几档，供输入框照着画菜单（renderer 不复刻判定）。
 *
 * 口径就是 Pi 的 `getSupportedThinkingLevels`：档位表里为 null 的档被滤掉，而 `max`/`xhigh`
 * 还要求表里**写过**才算数——没有档位表的模型（绝大多数第三方端点）因此拿到 low/medium/high
 * 三档，与改动前逐字一致。写过 max 的（opencode go 上的 GLM-5.3）才多出"最高"这一档。
 * 中间档的去重也顺带解决了：GLM-5.3 的表里 medium 是 null，菜单直接不画"中"，
 * 而不是画一个点了等于"高"的假选项。
 */
export function resolveThinkingLevels(mc: ModelConfig): ThinkingLevelChoice[] {
  if (!mc.supportsThinking) return []
  try {
    const supported = new Set(getSupportedThinkingLevels(buildModelFromConfig(mc)) as string[])
    const levels = UI_THINKING_LEVELS.filter((level) => supported.has(level))
    return levels.length > 0 ? levels : ['low', 'medium', 'high']
  } catch {
    return ['low', 'medium', 'high']
  }
}

/**
 * 这个模型的思考能不能关掉，供输入框决定要不要画"关闭思考"那一行。
 *
 * 关不掉的模型（GLM-5.3、grok-4 系）上，那一行是个假开关：点了不生效，还可能让请求被服务端
 * 直接拒。与 resolveThinkingOffLevel 同源——那边负责发请求时落到最低档，这边负责界面上别画出来。
 */
export function thinkingCannotBeDisabled(mc: ModelConfig): boolean {
  if (!mc.supportsThinking) return false
  try {
    return resolveThinkingOffLevel(buildModelFromConfig(mc)) !== 'off'
  } catch {
    return false   // 构造不出模型对象就当没有这个约束，不替用户做决定
  }
}

export function resolveThinkingOffLevel(model: Model<any>): 'off' | ThinkingLevelChoice {
  const clamped = clampThinkingLevel(model, 'off')
  if (clamped === 'off') return 'off'
  if (clamped === 'minimal') return 'low'                      // UI 没有 minimal，就近取最轻的那档
  if (clamped === 'xhigh') return 'high'                       // 同理：xhigh 由 Pi 的 clamp 从 high 走到
  return clamped as ThinkingLevelChoice
}

function validThinkingBudgets(value: unknown): value is ThinkingBudgets {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const budgets = value as Record<string, unknown>
  const values = [budgets.low, budgets.medium, budgets.high]
  if (!values.every(v => typeof v === 'number' && Number.isInteger(v) && v > 0)) return false
  const [low, medium, high] = values as number[]
  return low <= medium && medium <= high
}

/** 只有直连 Model Studio 才使用 OpenPipal 的 Qwen3.7 token 预算默认值。 */
function isDirectDashScopeEndpoint(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase()
    return /^dashscope(?:-[a-z0-9]+)?\.aliyuncs\.com$/.test(hostname)
      || hostname.endsWith('.dashscope.aliyuncs.com')
  } catch {
    return false
  }
}

function isAutoBudgetQwenModel(model: string): boolean {
  const normalized = model.toLowerCase()
  return /qwen3(?:[._-]\d+)?/.test(normalized) && !/coder/.test(normalized)
}

/**
 * Qwen 思考预算的唯一解析口径。
 * 显式模型/服务商配置优先；只有官方 Model Studio 的非 Coder Qwen3 才自动启用默认档位，
 * 第三方网关保持保守（纯开关），由设置页显式声明其是否透传 thinking_budget。
 */
export function resolveQwenThinkingBudgets(mc: ModelConfig): ThinkingBudgets | null {
  if (resolveThinkingFormat(mc) !== 'qwen') return null
  // Token Plan 的 Qwen3.8 原生支持 reasoning_effort；给它附加 3.7 的
  // thinking_budget 会把两个代际的协议混在同一个请求里。
  if (usesNativeQwenReasoningEffort(mc)) return null
  if (mc.thinkingBudgets === null) return null
  if (validThinkingBudgets(mc.thinkingBudgets)) return { ...mc.thinkingBudgets }
  if (isDirectDashScopeEndpoint(mc.baseUrl) && isAutoBudgetQwenModel(mc.model)) {
    return { ...DEFAULT_QWEN_THINKING_BUDGETS }
  }
  return null
}

/** Qwen 的三种实际控制方式，必须按服务商 + 模型分辨，不能只按模型名猜。 */
export type QwenThinkingControl = 'toggle' | 'budget' | 'effort'

export function resolveQwenThinkingControl(mc: ModelConfig): QwenThinkingControl {
  if (resolveThinkingFormat(mc) !== 'qwen') return 'toggle'
  if (usesNativeQwenReasoningEffort(mc)) return 'effort'
  return resolveQwenThinkingBudgets(mc) ? 'budget' : 'toggle'
}

/**
 * Qwen 把思考 token 计入 completion 上限；部分兼容模板的 max_completion_tokens
 * 恰好等于 thinking_budget 会被服务端拒绝。原生 Qwen 模型元数据通常已经给出更大
 * 的上限；这里仅为旧/第三方模板补最小的 2K 输出余量，不改没有显式上限的请求。
 */
function ensureQwenBudgetOutputHeadroom(payload: Record<string, any>, thinkingBudget: number): void {
  for (const field of ['max_completion_tokens', 'max_tokens']) {
    const current = payload[field]
    if (typeof current === 'number' && Number.isFinite(current) && current <= thinkingBudget) {
      payload[field] = thinkingBudget + 2_048
      return
    }
  }
}

/**
 * 请求体里实际带出去的思考参数，给日志对账用（只读，不改请求）。
 * 各家方言字段不同：Responses 是 reasoning.effort，Chat Completions 是 reasoning_effort，
 * Anthropic 是 thinking / output_config，Qwen 是 enable_thinking / thinking_budget。
 * 一个都没带时返回 '-'。
 */
export function describeRequestThinking(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '-'
  const source = payload as Record<string, unknown>
  const parts = ['reasoning', 'reasoning_effort', 'thinking', 'output_config', 'enable_thinking', 'thinking_budget']
    .filter(key => source[key] !== undefined)
    .map(key => `${key}=${JSON.stringify(source[key])}`)
  // 支持对话中途换档的 Responses 模型：顶层 reasoning.effort 恒为 medium，真正的档位在 input 里
  // 最后一条 configuration_update 上（Pi 的做法）。只看顶层会把 high 和 low 都读成 medium。
  const updates = Array.isArray(source.input)
    ? (source.input as any[]).filter(item => item?.type === 'configuration_update')
    : []
  const last = updates[updates.length - 1]
  if (last) parts.push(`configuration_update=${JSON.stringify(last.reasoning)}`)
  return parts.join(' ') || '-'
}

/**
 * 补齐 Pi 原生目录之外的模型方言：
 * - Z.AI：把旧 enable_thinking 改写为 thinking 对象，并注入 GLM 5.2 reasoning_effort
 * - Qwen3.7：保留 Pi 生成的 enable_thinking，并按 OpenPipal 档位注入 thinking_budget
 * - Token Plan Qwen3.8：完全保留 Pi 原生 payload（enable_thinking + reasoning_effort）
 * 返回新对象，不原地修改 Pi 提供的 payload，便于测试和并发安全。
 */
export function adaptModelRequestPayload(
  payload: unknown,
  mc: ModelConfig,
  opts?: { reasoningEffort?: ThinkingLevelChoice }
): unknown {
  if (!usesOpenAICompletions(mc)) return payload
  const format = resolveThinkingFormat(mc)
  if (format !== 'zai' && format !== 'qwen') return payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload

  const source = payload as Record<string, any>
  const next: Record<string, any> = { ...source }
  if (format === 'qwen') {
    if (source.enable_thinking === true) {
      const budgets = resolveQwenThinkingBudgets(mc)
      if (budgets && !Number.isInteger(source.thinking_budget)) {
        // 预算表只有 low/medium/high 三档；'max' 是 Pi 档位表带来的第四档，取最高的那份预算
        const choice = opts?.reasoningEffort ?? 'low'
        const thinkingBudget = budgets[choice === 'max' ? 'high' : choice]
        next.thinking_budget = thinkingBudget
        ensureQwenBudgetOutputHeadroom(next, thinkingBudget)
        return next
      }
      return payload
    }
    if (Object.prototype.hasOwnProperty.call(source, 'thinking_budget')) {
      delete next.thinking_budget
      return next
    }
    return payload
  }

  const hasThinkingControl = Object.prototype.hasOwnProperty.call(source, 'enable_thinking')
    || (source.thinking && typeof source.thinking === 'object')

  if (hasThinkingControl) {
    const enabled = source.enable_thinking === true || source.thinking?.type === 'enabled'
    delete next.enable_thinking
    next.thinking = enabled
      ? { type: 'enabled', clear_thinking: false }
      : { type: 'disabled' }

    // GLM-5.2+ 开思考时必须带 reasoning_effort（2026-07-28 网关实测：缺省不发=不思考；
    // 5.3 起缺省则是按官方默认的 max 猛想）。档位优先级：pi 已生成的字段 > 用户所选档位（opts）
    // > 'low'（辅助路径默认轻量）。
    if (enabled && supportsZaiReasoningEffort(mc.model)) {
      next.reasoning_effort = typeof source.reasoning_effort === 'string'
        ? source.reasoning_effort
        : (opts?.reasoningEffort ?? 'low')
    } else if (!enabled) {
      delete next.reasoning_effort
    }
  }

  // GLM 4.6+ 只有同时开启 stream + tool_stream 才会逐步返回工具参数。
  if (source.stream === true && Array.isArray(source.tools) && source.tools.length > 0) {
    next.tool_stream = true
  }

  return next
}

export function createModelPayloadAdapter(
  mc: ModelConfig = getEffectiveModelConfig(),
  opts?: { reasoningEffort?: ThinkingLevelChoice }
) {
  return (payload: unknown): unknown => adaptModelRequestPayload(payload, mc, opts)
}

/**
 * 单次连接尝试（原 testConnection 主体抽出，供编排层重试复用）。
 *
 * 与真实对话同源、同管线：
 * - buildModelFromConfig 构建 Model（custom 默认走 groq completions 模板；GLM 走 zai 模板）
 * - pi-ai 的 completeSimple 直接对该 Model 发请求（不经 OpenAI SDK，不经 Pi Agent 工具循环）
 * - 请求形状对齐对话：带一个 dummy 工具（工具序列化路径必须被覆盖）+ 按
 *   modelConfig.supportsThinking 复刻 pi-agent-service 的 thinkingLevel 决策
 *   （'low'/'off' → 对应方言字段），并经 onPayload 做 GLM 新协议改写
 * - apiKey 走 completeSimple 的 options.apiKey（pi-ai 各 provider 均优先用它，
 *   不改全局 env，避免并发测试互相污染）
 * - content-type 门闩：实测发现 baseUrl 缺 /v1 时网关返回 HTTP 200 + text/html（SPA
 *   catch-all）。pi-ai 请求时按 SSE 流解析 body，非法 SSE 帧被静默解析成 0 个 chunk——
 *   stopReason 仍是 'stop'、不报错，是最阴险的假成功。必须用 onResponse 读 content-type
 *   兜底，JSON/event-stream 之外一律判定为"网关返回了非 API 响应"
 * - nonApiResponse：content-type 门闩触发，或 friendlyProviderError 判定 raw 里含 HTML
 *   标签（网关返回了网页），两种情况都置 true——供编排层判断"要不要试着补 /v1 重试"
 */
async function attemptConnection(modelConfig: ModelConfig): Promise<{ ok: boolean; error?: string; errorKey?: string; errorParams?: Record<string, string>; model?: string; nonApiResponse?: boolean }> {
  const model = buildModelFromConfig(modelConfig)
  const thinkingLevel: 'off' | ThinkingLevel = resolveAuxThinkingLevel(modelConfig, model)

  const context: Context = {
    messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }],
    tools: [{ name: 'ping', description: '连接测试占位工具（不会被调用），用于覆盖工具序列化路径', parameters: Type.Object({}) }]
  }

  const TIMEOUT_MS = 15000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  const TIMED_OUT = Symbol('timeout')
  let responseContentType = ''

  try {
    const completion = completeSimple(model, context, {
      apiKey: modelConfig.apiKey,
      maxTokens: 16,
      maxRetries: 1,
      reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
      signal: controller.signal,
      timeoutMs: TIMEOUT_MS,
      onPayload: createModelPayloadAdapter(modelConfig),
      onResponse: (resp) => { responseContentType = resp.headers['content-type'] || resp.headers['Content-Type'] || '' }
    })
    const result = await Promise.race([
      completion,
      new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), TIMEOUT_MS))
    ])

    if (result === TIMED_OUT || result.stopReason === 'aborted') {
      // race 甩开的 completion 在 abort 后才 reject，不接住会变成 unhandled rejection
      completion.catch(() => {})
      return { ok: false, error: '连接超时（15s）', errorKey: 'settings.model.errors.connectionTimeout' }
    }
    const ct = responseContentType.toLowerCase()
    if (ct && !ct.includes('json') && !ct.includes('event-stream')) {
      return {
        ok: false,
        error: nonApiResponseMessage(modelConfig.baseUrl),
        nonApiResponse: true,
        errorKey: 'settings.model.errors.nonApiResponse',
        errorParams: { baseUrl: modelConfig.baseUrl }
      }
    }

    // Pi 0.83 会把 text/html 当作一条无 finish_reason 的错误流；content-type
    // 是更早也更可靠的证据，必须先于 stopReason 判断，否则 /v1 探测退化失效。
    if (result.stopReason === 'error') {
      // errorMessage 为空时的 'API 返回错误' 是本进程自造的兜底文案（非网关原文）——只有这种
      // 情况才配 errorKey；一旦网关给了真实文本，翻译必须让位给原文透传（红线：不能篡改网关证据）。
      const errorMessageEmpty = !result.errorMessage
      const raw = result.errorMessage || 'API 返回错误'
      const nonApiResponse = /<!doctype|<html/i.test(raw)
      return {
        ok: false,
        error: friendlyProviderError(raw, modelConfig.baseUrl),
        nonApiResponse,
        ...(nonApiResponse
          ? { errorKey: 'settings.model.errors.nonApiResponse', errorParams: { baseUrl: modelConfig.baseUrl } }
          : errorMessageEmpty
            ? { errorKey: 'settings.model.errors.apiError' }
            : {})
      }
    }

    return {
      ok: true,
      model: result.responseModel || result.model || modelConfig.model
    }
  } catch (err: unknown) {
    const diag = extractDiagnosticError(err)
    const nonApiResponse = /<!doctype|<html/i.test(diag.message || '')
    return {
      ok: false,
      error: friendlyProviderError(diag.message, modelConfig.baseUrl),
      nonApiResponse,
      // diag.message 为空时 friendlyProviderError 内部兜底成 '连接失败'——同属本进程自造文案，
      // 复用既有 connectionFailed key，不新开条目。
      ...(nonApiResponse
        ? { errorKey: 'settings.model.errors.nonApiResponse', errorParams: { baseUrl: modelConfig.baseUrl } }
        : !diag.message
          ? { errorKey: 'settings.model.errors.connectionFailed' }
          : {})
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 测试 API 连接（编排层）。
 *
 * 用户只想填裸网址（如 https://x666.me），但不能固定拼 /v1——现有 preset 里既有
 * /compatible-mode/v1（前缀带 v1）也有 /v1/ai/cloudbase（v1 在中间）这类反例。
 * 策略：先按用户原样尝试；只有失败且判定为"网关返回了非 API 响应"、且 baseUrl 还不是
 * /v1 结尾时，才补 /v1 重试一次。补全成功则把 correctedBaseUrl 带回去（渲染层据此回填
 * 输入框），不自动写 config——保存动作仍由用户点保存触发。
 */
export async function testConnection(modelConfig: ModelConfig): Promise<{ ok: boolean; error?: string; errorKey?: string; errorParams?: Record<string, string>; model?: string; correctedBaseUrl?: string }> {
  const first = await attemptConnection(modelConfig)
  if (first.ok) return { ok: true, model: first.model }

  // Anthropic 格式的 baseUrl 约定和 OpenAI 兼容协议正相反：根地址不带 /v1，SDK 内部自己拼
  // /v1/messages（见 createCustomAnthropicModel 注释）。补 /v1 只会把请求打错（变成
  // <root>/v1/v1/messages 404），必须整段跳过这个探测重试，直接把原始错误透传回去。
  // 'openai-responses' 不在这条排除名单里：它的 baseUrl 约定和默认 'openai' completions
  // 分支同源——都是"根地址 + /v1"，OpenAI SDK 只在其后拼 /chat/completions 或 /responses
  // （见 createCustomResponsesModel 注释），所以补 /v1 探测重试对它同样合理，与 'openai' 同待遇。
  if (modelConfig.apiFormat === 'anthropic' || !first.nonApiResponse || !shouldRetryWithV1(modelConfig.baseUrl)) {
    return { ok: false, error: first.error, errorKey: first.errorKey, errorParams: first.errorParams }
  }

  const correctedBaseUrl = appendV1(modelConfig.baseUrl)
  const retry = await attemptConnection({ ...modelConfig, baseUrl: correctedBaseUrl })

  if (retry.ok) {
    return { ok: true, model: retry.model, correctedBaseUrl }
  }
  if (!retry.nonApiResponse) {
    // /v1 打到了真 API，只是网关另有问题（如 503）——比"返回了网页"更接近真相
    // 拼接模板本身是本进程自造文案（非网关原文）——单独开 key；内嵌的 retry.error 原样带入
    // 参数，网关原文该透传的部分继续透传，不因外层套了个翻译模板就被吞掉。
    return {
      ok: false,
      error: `已自动尝试 ${correctedBaseUrl}：${retry.error}`,
      errorKey: 'settings.model.errors.autoRetryFailed',
      errorParams: { baseUrl: correctedBaseUrl, error: retry.error || '' }
    }
  }
  // 补 /v1 也没用，别误导——返回原始错误
  return { ok: false, error: first.error, errorKey: first.errorKey, errorParams: first.errorParams }
}

/**
 * 检查是否已配置 API Key
 */
export function hasApiKey(): boolean {
  const mc = getEffectiveModelConfig()
  return !!mc.apiKey
}

/**
 * 判断是否使用用户自定义配置（而非内置 .env 回退）
 */
export function isUserCustomConfig(): boolean {
  const config = loadConfig()
  return !!config.modelConfig?.apiKey
}

/**
 * 清除用户自定义模型配置，回退到内置
 */
export function clearModelConfig(): void {
  const config = loadConfig()
  delete config.modelConfig
  saveConfig(config)
  console.log('[Config] 已清除自定义配置，回退到内置')
}

// --- Pi 模型配置 ---

import type { Model, Context, ThinkingLevel } from '@earendil-works/pi-ai/compat'
import { getModel as piGetModel, getModels as piGetModels, getProviders as piGetProviders, getSupportedThinkingLevels, clampThinkingLevel, completeSimple, extractDiagnosticError } from '@earendil-works/pi-ai/compat'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { Type } from 'typebox'
import { getDataRoot } from './data-root'

/**
 * OpenPipal provider → Pi provider 映射
 */
const PROVIDER_MAP: Record<string, string> = {
  openai: 'openai',
  anthropic: 'anthropic',
  openrouter: 'openrouter',
  google: 'google',
  xai: 'xai',
  groq: 'groq',
  mistral: 'mistral',
  cerebras: 'cerebras',
  zai: 'zai',
  'qwen-token-plan': 'qwen-token-plan',
  'qwen-token-plan-cn': 'qwen-token-plan-cn',
}

type NativeQwenTokenPlanProvider = 'qwen-token-plan' | 'qwen-token-plan-cn'

const QWEN_TOKEN_PLAN_HOSTS: Readonly<Record<string, NativeQwenTokenPlanProvider>> = {
  'token-plan.ap-southeast-1.maas.aliyuncs.com': 'qwen-token-plan',
  'token-plan.cn-beijing.maas.aliyuncs.com': 'qwen-token-plan-cn'
}

function isNativeQwenTokenPlanProvider(value: string | undefined): value is NativeQwenTokenPlanProvider {
  return value === 'qwen-token-plan' || value === 'qwen-token-plan-cn'
}

function isQwenModel(model: string | undefined): boolean {
  return /(?:^|\/)qwen/i.test(model || '')
}

/**
 * Pi 0.81+ 把 Token Plan（国际/CN）列为原生 provider。已有配置仍可保持
 * provider='custom'：只要它指向官方 Token Plan 或直连 DashScope，并且模型在
 * Pi 的目录中，就自动使用这条原生模型定义，而不把用户迁移到新的设置格式。
 */
function resolveNativeQwenProvider(mc: ModelConfig): NativeQwenTokenPlanProvider | undefined {
  if (!isQwenModel(mc.model)) return undefined
  if (isNativeQwenTokenPlanProvider(mc.provider)) return mc.provider
  try {
    const host = new URL(mc.baseUrl).hostname.toLowerCase()
    const tokenPlanProvider = QWEN_TOKEN_PLAN_HOSTS[host]
    if (tokenPlanProvider) return tokenPlanProvider
  } catch {
    return undefined
  }
  // DashScope 直连没有单独的 Pi provider；复用同一官方 Qwen 模型目录作为
  // 元数据来源，但保留用户填写的 DashScope baseUrl 和 key。
  return isDirectDashScopeEndpoint(mc.baseUrl) ? 'qwen-token-plan-cn' : undefined
}

function getNativeQwenModelTemplate(mc: ModelConfig): Model<any> | undefined {
  const provider = resolveNativeQwenProvider(mc)
  if (!provider) return undefined
  const exact = piGetModel(provider as any, mc.model as any) as Model<any> | undefined
  if (exact) return exact

  // Pi 0.84.1 将目录里的预览名称收敛为 qwen3.8-max。旧 OpenPipal 配置仍可能
  // 保存 qwen3.8-max-preview；只借用新目录的能力元数据，createNativeQwenModel
  // 会把 id 覆盖回用户原值，避免升级后静默改发另一个模型名。
  if (mc.model === 'qwen3.8-max-preview') {
    return piGetModel(provider as any, 'qwen3.8-max' as any) as Model<any> | undefined
  }
  return undefined
}

/** Token Plan Qwen3.8 的 Pi 原生目录声明 supportsReasoningEffort=true。 */
function usesNativeQwenReasoningEffort(mc: ModelConfig): boolean {
  return !!(getNativeQwenModelTemplate(mc) as any)?.compat?.supportsReasoningEffort
}

/**
 * 从 Pi 原生 Qwen 目录构造运行时模型，并只覆盖用户配置的连接与能力字段。
 * 这样 Qwen3.7 Plus 拿到正确的 1M context / 64K maxTokens，Qwen3.8 则保留
 * Pi 的 thinkingLevelMap（UI 的“高”会由 Pi clamp 到 xhigh）。
 */
function createNativeQwenModel(mc: ModelConfig): Model<any> | undefined {
  const template = getNativeQwenModelTemplate(mc)
  if (!template) return undefined
  return {
    ...template,
    id: mc.model,
    baseUrl: mc.baseUrl || template.baseUrl,
    reasoning: mc.supportsThinking ?? template.reasoning,
    input: mc.supportsImages === false
      ? ['text']
      : (mc.supportsImages === true ? ['text', 'image'] : template.input),
    contextWindow: mc.contextWindow || template.contextWindow
  } as Model<any>
}

function createZaiCompatModel(mc: ModelConfig): Model<any> {
  const zaiModels = piGetModels('zai' as any)
  const template = zaiModels.find((m: any) => m.id === 'glm-5.1')
    || zaiModels.find((m: any) => m.reasoning)
    || zaiModels[0]
  if (!template) {
    throw new Error('[Config] Pi 内置 zai 模型表为空，无法构造 GLM 端点')
  }

  const hasEffortDial = supportsZaiReasoningEffort(mc.model)
  // 档位表：先借 Pi 目录里同名模型的（唯一可信来源），借不到再看"这一代思考关不关得掉"。
  // 没有表 = Pi 认为 off 可用，而 5.3 起关思考本身就是非法状态，会被服务端直接拒。
  const levelMap = borrowThinkingLevelMap(mc.model)
    || (zaiThinkingAlwaysOn(mc.model) ? { ...GLM_ALWAYS_THINKING_LEVEL_MAP } : undefined)
  return {
    ...template,
    id: mc.model,
    baseUrl: mc.baseUrl,
    reasoning: !!mc.supportsThinking,
    input: mc.supportsImages === undefined
      ? template.input
      : (mc.supportsImages ? ['text', 'image'] : ['text']),
    contextWindow: mc.contextWindow || (hasEffortDial ? 1_000_000 : template.contextWindow),
    ...(levelMap ? { thinkingLevelMap: levelMap } : {}),
    compat: {
      ...(template as any).compat,
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: hasEffortDial,
      thinkingFormat: 'zai',
      zaiToolStream: true,
    }
  }
}

/**
 * 创建自定义 OpenAI 兼容模型（用于非标准 provider）。
 * 基于 groq 的模型模板（使用 openai-completions API），覆盖 baseUrl 和 id。
 */
/**
 * 借 Pi 目录里同名模型的 thinkingLevelMap —— 只借"档位表"这一项。
 *
 * 它是**模型内在属性**（这个模型认哪几档、能不能关思考），跟端点无关；baseUrl/协议属于端点，
 * 那两个必须听用户的网关。同一个 model id 在多个 provider 下出现且表不一致时（1220 条里有 75 个
 * 这种，多半是某家把档位降级了）就不借——认不准就不认。
 *
 * 出处：2026-08-15 grok 事故。硬编码一张从错误话术猜来的表，跟 Pi 的生成数据是矛盾的。
 * 当前 grok-4.6 拿到的是 off:null（不能关思考）+ low/medium/high/xhigh，四个 provider 完全一致。
 */
let piLevelMapIndex: Map<string, Record<string, unknown> | null> | null = null

function borrowThinkingLevelMap(modelId: string | undefined): Record<string, unknown> | undefined {
  const id = (modelId || '').trim()
  if (!id) return undefined
  if (!piLevelMapIndex) {
    const index = new Map<string, Record<string, unknown> | null>()
    try {
      for (const provider of piGetProviders() as unknown as string[]) {
        for (const model of piGetModels(provider as any) as any[]) {
          if (!model?.id || !model.thinkingLevelMap) continue
          const seen = index.get(model.id)
          if (seen === null) continue                                   // 已判定为不一致
          if (seen && JSON.stringify(seen) !== JSON.stringify(model.thinkingLevelMap)) {
            index.set(model.id, null)
            continue
          }
          index.set(model.id, model.thinkingLevelMap)
        }
      }
    } catch { /* 目录读不出来就不借 */ }
    piLevelMapIndex = index
  }
  return piLevelMapIndex.get(id) || undefined
}

/**
 * 自定义 OpenAI 兼容端点只向模板借**协议形状**（api / provider），模型自己的事实不借——
 * 模板是 groq 目录里随手挑的一个，它是谁由 Pi 的目录决定，不由我们决定。
 *
 * 2026-12-08 升 Pi 1.8.0 时实撞：groq 目录从 7 个模型减到 4 个、已经没有不带思考的，回落到的
 * gpt-oss-120b 把三样东西带给了**所有**自定义端点——"思考关不掉"的档位表（设置里「关闭思考」
 * 那一行消失、关思考被挪成 low）、65536 的输出上限（原来 131072）、它自己的单价（用量里的花费
 * 高出约 7 倍）。下面两个数沿用升级前那个模板（llama-3.1-8b-instant）给的值，行为不变；
 * 自定义端点的真实单价我们并不知道。档位表见 borrowThinkingLevelMap：借得到用借的，借不到就没有。
 */
const CUSTOM_COMPAT_MAX_TOKENS = 131072
const CUSTOM_COMPAT_COST = { input: 0.05, output: 0.08, cacheRead: 0, cacheWrite: 0 }

function createCustomCompatModel(mc: ModelConfig): Model<any> {
  const thinkingFormat = resolveThinkingFormat(mc)
  if (thinkingFormat === 'zai') {
    return createZaiCompatModel(mc)
  }

  // 用 groq provider 模型作为模板——使用标准 openai-completions API（/v1/chat/completions）
  // 不能用 openai provider：Pi 已全面迁移到 Responses API（/v1/responses），代理不支持
  const groqModels = piGetModels('groq' as any)
  const template = groqModels.find((m: any) => !m.reasoning) || groqModels[0]
  if (!template) {
    const openaiModels = piGetModels('openai' as any)
    return {
      ...(openaiModels[0] || {}),
      id: mc.model,
      baseUrl: mc.baseUrl,
      reasoning: !!mc.supportsThinking,
      ...(mc.contextWindow ? { contextWindow: mc.contextWindow } : {})
    }
  }
  // 覆盖 id 和 baseUrl，保留 openai-completions 的 API 调用格式
  // 对自定义兼容端点，禁用 OpenAI 专有特性以兼容各类代理（302.ai、x666 等）
  const compat: any = {
    ...(template as any).compat,
    supportsStore: false,
    supportsStrictMode: false,
    supportsDeveloperRole: false,
  }
  // 用户声明 supportsThinking=true 时：注入已解析的思考方言。
  // Qwen 走 enable_thinking，DeepSeek/OpenAI 走各自参数；Z.AI 在上方独立分支处理。
  // 不声明则保持原有"模板默认行为"（一般是不发 thinking 字段，模型默认行为）。
  // 未配置时 resolveThinkingFormat 仍以 qwen 作历史兼容回落。
  if (mc.supportsThinking) {
    compat.thinkingFormat = thinkingFormat
    // openai 方言的档位靠 pi 的 reasoning_effort 分支，该分支要求 compat 位显式开
    //（groq 模板缺省不带）——否则档位菜单选了也发不出去，成为无实效的 UI 谎言。
    if (thinkingFormat === 'openai') compat.supportsReasoningEffort = true
  }
  // 档位表不猜，去 Pi 目录借同名模型的（见 borrowThinkingLevelMap）。
  // 上一版这里是硬编码的 grok 表 { medium: null, max: 'max' }，取值来自网关错误话术
  //（"please use low, high, or max"）——而 Pi 从 models.dev 生成的数据说的是
  // low/medium/high 合法、max 不合法，两者矛盾，且 Pi 那份有出处。
  const borrowedLevels = mc.supportsThinking ? borrowThinkingLevelMap(mc.model) : undefined
  // 图片能力按声明走：默认支持（Qwen-VL/GPT-4o 等多模态端点），显式 false = 纯文本模型，
  // 让 pi-ai 的 downgradeUnsupportedImages 把历史图片降级为占位文本而不是发给网关吃 400
  return {
    ...template,
    id: mc.model,
    baseUrl: mc.baseUrl,
    reasoning: !!mc.supportsThinking,  // Pi 内部条件之一：model.reasoning 必须为真
    compat,
    // 显式写出来、不用条件展开：没借到时要盖掉模板自带的表（见 CUSTOM_COMPAT_MAX_TOKENS 上方的说明）
    thinkingLevelMap: borrowedLevels,
    maxTokens: CUSTOM_COMPAT_MAX_TOKENS,
    cost: { ...CUSTOM_COMPAT_COST },
    input: mc.supportsImages === false ? ['text'] : ['text', 'image'],
    // 用户填的窗口必须传给 pi-ai：它每次请求前按 contextWindow − 估算载荷 − 4096 夹 max_tokens，
    // 最低夹到 1。2026-09-18 实案：deepseek-flash 预设填了 1M，这里漏传、pi-ai 拿到模板的 131072，
    // 对话真实载荷过 12.7 万后工具调用之后那次请求 max_tokens=1，模型吐 1 个 token 就停，
    // 用户看到"连续两次空完成"。其余四条构造路径都传了，这条不能例外。
    contextWindow: mc.contextWindow || template.contextWindow
  }
}

/**
 * 创建自定义 Anthropic Messages 格式模型（第三方抄 Anthropic 协议的网关）。
 * 基于 Pi 内置 anthropic provider 的模型模板，覆盖 baseUrl 和 id——与
 * createCustomCompatModel 对称的结构（模板取字段，只换 id/baseUrl/能力位）。
 *
 * baseUrl 约定（已读 node_modules/@earendil-works/pi-ai 的 anthropic provider 源码核实）：
 * - Pi 内置 anthropic 模板 baseUrl = 'https://api.anthropic.com'（不带 /v1）
 * - createClient() 用 `new Anthropic({ baseURL: model.baseUrl, apiKey, ... })`
 * - @anthropic-ai/sdk 内部固定 `client.post('/v1/messages', ...)`——baseURL 只是根地址，
 *   /v1/messages 由 SDK 自己拼接，不需要（也不应该）用户在 baseUrl 里带 /v1
 * 用户该怎么填：填网关的「根地址」（如 https://your-gateway.com），不要带 /v1 或
 * /v1/messages；填错带 /v1 会打到 <root>/v1/v1/messages 变 404。UI 提示文案需要体现这点。
 *
 * provider 字段刻意不覆盖，保留模板的 'anthropic'：
 * - ensurePiApiKey(model.provider) → setApiKeyEnv('anthropic', apiKey) →
 *   PROVIDER_ENV_MAP['anthropic'] = 'ANTHROPIC_API_KEY'（已登记，见下方），无需新增映射
 * - pi-ai 的 getEnvApiKey('anthropic') 兜底路径也认 ANTHROPIC_API_KEY，同源
 * 这与 createCustomCompatModel 不覆盖 groq 模板的 provider 字段是同一约定。
 */
function createCustomAnthropicModel(mc: ModelConfig): Model<any> {
  const anthropicModels = piGetModels('anthropic' as any)
  const template = anthropicModels.find((m: any) => !m.reasoning) || anthropicModels[0]
  if (!template) {
    // 理论不可达：Pi 内置 anthropic 模型表非空（截至集成时有 claude-3-5-haiku 等多个条目）。
    // 万一未来 Pi 版本清空了这张表，没有协议模板可抄，只能报错而不是伪造一个模型对象。
    throw new Error('[Config] Pi 内置 anthropic 模型表为空，无法构造自定义 Anthropic 端点')
  }
  // Claude Code 约定：模型名后缀 [1m] = 启用 1M 上下文。协议层实现是剥掉后缀发真实模型名，
  // 并附 anthropic-beta: context-1m-2025-08-07 请求头（Sonnet 4/4.5 世代 1M 是 beta opt-in；
  // 新世代模型 1M 默认开启、多带这个头无害）。国内网关普遍要求显式启用（实测报错
  // "请启用 1m 上下文后重试"），这里对齐 Claude Code 行为让用户填 xxx[1m] 即可。
  const oneMillion = /\[1m\]\s*$/i.test(mc.model)
  const realModelId = oneMillion ? mc.model.replace(/\[1m\]\s*$/i, '').trim() : mc.model
  return {
    ...template,
    id: realModelId,
    baseUrl: mc.baseUrl,
    reasoning: !!mc.supportsThinking,
    input: mc.supportsImages === false ? ['text'] : ['text', 'image'],
    // [1m] 时上下文窗口兜底 1M（用户手填的 contextWindow 仍优先）
    contextWindow: mc.contextWindow || (oneMillion ? 1_000_000 : template.contextWindow),
    ...(oneMillion
      ? { headers: { ...(template as any).headers, 'anthropic-beta': 'context-1m-2025-08-07' } }
      : {})
  }
}

/**
 * 创建自定义 OpenAI Responses API 格式模型（第三方抄 Responses 协议的网关）。
 * 与 createCustomAnthropicModel 结构对称：基于 Pi 内置 openai provider 的模型模板
 * （模板本身就是 api:'openai-responses'——Pi 已全面迁移 openai provider 到 Responses API，
 * 见 createCustomCompatModel 顶部注释），只覆盖 id/baseUrl/能力位。
 *
 * baseUrl 约定（已读 node_modules/@earendil-works/pi-ai 的 openai-responses provider 源码核实）：
 * - Pi 内置 openai 模板 baseUrl = 'https://api.openai.com/v1'（带 /v1）
 * - createClient() 用 `new OpenAI({ baseURL: model.baseUrl, ... })`
 * - openai SDK 的 client.responses.create() 内部固定请求 '/responses' 相对路径——baseURL
 *   只是"根地址+版本前缀"，/v1 必须留在 baseUrl 里，完整端点形状是 {baseUrl}/responses，
 *   即 {根地址}/v1/responses。这与默认 'openai' completions 分支（{baseUrl}/chat/completions，
 *   baseUrl 同样带 /v1）是同一约定，和 createCustomAnthropicModel 的"根地址不带 /v1"正相反。
 *
 * compat 字段刻意不覆盖：OpenAIResponsesCompat 只有 sendSessionIdHeader/
 * supportsLongCacheRetention 两个开关，默认值（true/true）对第三方网关无害，不像
 * completions 分支需要显式关掉 store/strictMode/developerRole 那些 OpenAI 专有特性。
 *
 * provider 字段同样不覆盖，保留模板的 'openai'——ensurePiApiKey/setApiKeyEnv 对 'openai'
 * 有专门兜底（见 setApiKeyEnv 注释），且 attemptConnection 已经把 apiKey 通过
 * options.apiKey 直传，不依赖环境变量这条路径。
 */
function createCustomResponsesModel(mc: ModelConfig): Model<any> {
  const openaiModels = piGetModels('openai' as any)
  // 目录里有同名的 Responses 模型就拿它当模板：协议是用户声明的、地址是用户的，但模型自身的事实
  // （思考档位表、单价、输出上限）跟着模型名走。否则这些全是无关模板的值——gpt-6.1-sol 不能关思考
  // （thinkingLevelMap.off=null），照旧模板发 effort:'none' 会被接口 400 拒掉，子代理 / 团队成员
  // （固定关思考）一上来就死（2026-11-12 实案）；花费也按模板的 30/60 美元算，高出十几倍。
  const sameId = openaiModels.find((m: any) => m.id === (mc.model || '').trim() && m.api === 'openai-responses')
  const template = sameId || openaiModels.find((m: any) => !m.reasoning) || openaiModels[0]
  if (!template) {
    // 理论不可达：Pi 内置 openai 模型表非空（截至集成时有 gpt-4/gpt-4-turbo 等多个条目）。
    throw new Error('[Config] Pi 内置 openai 模型表为空，无法构造自定义 Responses 端点')
  }
  return {
    ...template,
    id: mc.model,
    baseUrl: mc.baseUrl,
    reasoning: !!mc.supportsThinking,
    input: mc.supportsImages === false ? ['text'] : ['text', 'image'],
    contextWindow: mc.contextWindow || template.contextWindow
  }
}

/**
 * 从 ModelConfig 构造 Pi Model 对象（纯函数版，不读全局）。
 * 1. custom + apiFormat==='anthropic'：走自定义 Anthropic Messages 协议
 * 1b. custom + apiFormat==='openai-responses'：走自定义 OpenAI Responses 协议
 * 2. 先尝试映射到 Pi 的内置 provider+model
 * 3. 对于未映射的 provider，尝试通过 openrouter
 * 4. 兜底：创建自定义 OpenAI 兼容模型（使用用户配置的 baseUrl）
 */
/**
 * 我们的 provider 字符串 → Pi provider id。
 *
 * PROVIDER_MAP 里那 11 条其实全是恒等映射，它真正的作用是"允许名单"——而 Pi 目录里有 39 个
 * provider。名单外的（deepseek、opencode-go、moonshotai…）会掉进自定义兼容路径，协议/上下文/
 * 思考档位全靠猜，甚至被误路到别人家的端点。所以名单改成兜底：**Pi 认识的 id 一律直接认**，
 * PROVIDER_MAP 只留给"我们的叫法 ≠ Pi 的叫法"的别名（目前没有，保留给将来）。
 */
function resolvePiProvider(provider: string | undefined): string | undefined {
  const name = (provider || '').trim()
  if (!name || name === 'custom') return undefined
  const alias = PROVIDER_MAP[name]
  if (alias) return alias
  try {
    return (piGetProviders() as unknown as string[]).includes(name) ? name : undefined
  } catch {
    return undefined
  }
}

/** 端点归一化：去尾斜杠、小写、只保留 协议+host+path（查询串/片段不参与比对） */
function normalizeEndpoint(baseUrl: string | undefined): string {
  const trimmed = (baseUrl || '').trim().replace(/\/+$/, '')
  try {
    const u = new URL(trimmed)
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`.toLowerCase()
  } catch {
    return trimmed.toLowerCase()
  }
}

/**
 * 归一化 baseUrl → Pi provider 的反向索引，取自 Pi 自己的目录（不手抄，Pi 升级即自动跟上）。
 * 一址多 provider 的丢弃（qwen-token-plan 与 qwen-token-plan-individual 共址）：认不准就不认，
 * 那条路上游本来就有 QWEN_TOKEN_PLAN_HOSTS 专门处理。
 * 注意必须比对完整路径而非域名——opencode 与 opencode-go 同域不同路径
 * （/zen/v1 与 /zen/go/v1），只认 host 会认错家。
 */
let piEndpointIndex: Map<string, string> | null = null

/**
 * Pi 1.3 起把 OpenCode Zen / Go 搬到按协议分的 /inference/* 地址，用户存过的自定义端点还是旧的
 * 官方地址。旧地址仍认作同一家——认领到的是 Pi 的真条目，请求随条目走 Pi 现在的官方地址（同一家、同一把 key）。
 * 【日落条件】存量配置里不再有这两个地址时删掉。
 */
const LEGACY_PI_ENDPOINTS: Record<string, string> = {
  'https://opencode.ai/zen/v1': 'opencode',
  'https://opencode.ai/zen/go/v1': 'opencode-go'
}

function getPiEndpointIndex(): Map<string, string> {
  if (piEndpointIndex) return piEndpointIndex
  const index = new Map<string, string>()
  const ambiguous = new Set<string>()
  try {
    for (const provider of piGetProviders() as unknown as string[]) {
      for (const model of piGetModels(provider as any) as any[]) {
        if (!model?.baseUrl) continue
        const key = normalizeEndpoint(model.baseUrl)
        const seen = index.get(key)
        if (seen && seen !== provider) { ambiguous.add(key); continue }
        index.set(key, provider)
      }
    }
  } catch { /* 目录读不出来就当没有索引，退回自定义兼容路径 */ }
  ambiguous.forEach((key) => index.delete(key))
  const providers = new Set(index.values())
  for (const [endpoint, provider] of Object.entries(LEGACY_PI_ENDPOINTS)) {
    if (providers.has(provider) && !index.has(endpoint)) index.set(endpoint, provider)
  }
  piEndpointIndex = index
  return index
}

/**
 * 自定义端点的「双证据」认领：baseUrl 与 Pi 某个 provider 的官方地址完全一致，**且**该
 * provider 目录里确有用户填的这个 model id。两条都对上才认——只对上地址不够（同址可能挂着
 * 别人的模型），只对上模型名更不够（模型名满天飞）。认下来的收益是拿到 Pi 的真条目：
 * 协议、上下文窗口、能力位、思考档位表全都不用猜（grok-4.6 的 thinkingLevelMap.off=null
 * 就是"这个模型不能关思考"的机器可读表达，猜是猜不出来的）。
 *
 * 用户显式声明过的字段仍然覆盖 Pi——他面对的是自己的网关，是最后的证据源。
 */
function resolvePiCatalogModelForEndpoint(mc: ModelConfig): Model<any> | undefined {
  if (mc.provider !== 'custom') return undefined
  if (mc.apiFormat && mc.apiFormat !== 'openai') return undefined  // 显式声明了协议，尊重用户
  const provider = getPiEndpointIndex().get(normalizeEndpoint(mc.baseUrl))
  if (!provider) return undefined
  const modelId = (mc.model || '').trim()
  let model: Model<any> | undefined
  try {
    model = piGetModel(provider as any, modelId as any)
  } catch {
    return undefined
  }
  if (!model) return undefined
  return patchPiThinkingLevels({
    ...model,
    ...(mc.supportsThinking !== undefined ? { reasoning: mc.supportsThinking } : {}),
    ...(mc.supportsImages === false ? { input: ['text'] } : {}),
    ...(mc.contextWindow ? { contextWindow: mc.contextWindow } : {})
  })
}

/**
 * Pi 目录对 GLM-5.3 的思考数据还没跟上：zai 直连那条 `thinkingLevelMap` 是 null、
 * `supportsReasoningEffort` 是 false。照它发的后果是两头都错——用户关思考时发出
 * `thinking:{type:'disabled'}` 被服务端直接拒；开着思考又一个档位字段都不发，服务端按官方
 * 默认的 max 猛想。官方文档已经白纸黑字（见 zaiThinkingAlwaysOn），这里给条目补上机器可读的
 * 档位表。只补 zai 方言下的 5.3+，且只在 Pi 自己没写档位表时补（Pi 写了就以 Pi 为准）。
 * 【日落条件】Pi 的 zai/glm-5.3 条目补齐 thinkingLevelMap 后整个函数删掉。
 */
function patchStaleGlmThinkingLevels(model: Model<any>): Model<any> {
  if (!zaiThinkingAlwaysOn((model as any).id)) return model
  if ((model as any).thinkingLevelMap) return model
  if (piCompatThinkingFormat(model) !== 'zai') return model
  return {
    ...model,
    thinkingLevelMap: { ...GLM_ALWAYS_THINKING_LEVEL_MAP },
    compat: { ...(model as any).compat, supportsReasoningEffort: true }
  } as Model<any>
}

/**
 * Pi 1.5.0 目录把 opencode go 上的 deepseek-v4.1-flash 标成思考关不掉（`thinkingLevelMap.off = null`），
 * 实测不对：2026-11-17 直连 opencode.ai/inference/go 发 `thinking:{type:'disabled'}`，200、
 * reasoning_tokens=0、流里没有 reasoning_content；同一个模型的 DeepSeek 官方条目
 * （deepseek/deepseek-flash）本来就没有这一项。照目录走的后果：输入框不画「关」，存着「关」的
 * 对话也被压成 low。去掉 off 这一项，Pi 关思考时就照常发 disabled（openai-completions 的 deepseek 分支）。
 * 【日落条件】Pi 的 opencode-go/deepseek-v4.1-flash 条目不再写 off: null 后删掉。
 */
function patchOpencodeGoDeepseekOff(model: Model<any>): Model<any> {
  const map = (model as any).thinkingLevelMap
  if ((model as any).provider !== 'opencode-go' || (model as any).id !== 'deepseek-v4.1-flash') return model
  if (map?.off !== null) return model
  const { off: _off, ...levels } = map
  return { ...model, thinkingLevelMap: levels } as Model<any>
}

/** Pi 目录条目的思考档位表补丁，三个取条目的出口共用 */
function patchPiThinkingLevels(model: Model<any>): Model<any> {
  return patchOpencodeGoDeepseekOff(patchStaleGlmThinkingLevels(model))
}

/**
 * OpenCode 网关（Zen / Go）硬性要求每个请求带 `x-opencode-session`，不带直接 400
 * MissingSessionID（2026-09-20 实案；官方文档 opencode.ai/docs/go「Where can I use it」）。
 * Pi 只在 pi-coding-agent 的 AgentSession 里补这个头，我们是裸 Agent + pi-ai，得自己带。
 * 头挂在 model.headers 上是因为它是唯一覆盖所有出口的地方——主对话、子代理、标题、记忆抽取、
 * 测试连接都从 buildModelFromConfig 拿模型，pi-ai 建客户端时会并入 model.headers。
 * 这里放的是进程级兜底 id；有对话 id 的路径由 withSessionStreamOptions 按对话覆盖。
 */
const OPENCODE_SESSION_HEADER = 'x-opencode-session'
const OPENCODE_FALLBACK_SESSION_ID = randomUUID()

function isOpencodeGatewayModel(model: { provider?: string; baseUrl?: string }): boolean {
  return model.provider === 'opencode' || model.provider === 'opencode-go' || hostnameOf(model.baseUrl || '') === 'opencode.ai'
}

function withOpencodeSessionHeader(model: Model<any>): Model<any> {
  if (!isOpencodeGatewayModel(model)) return model
  return {
    ...model,
    headers: { [OPENCODE_SESSION_HEADER]: OPENCODE_FALLBACK_SESSION_ID, ...(model as any).headers }
  } as Model<any>
}

export function buildModelFromConfig(mc: ModelConfig): Model<any> {
  return withOpencodeSessionHeader(resolveModelFromConfig(mc))
}

function resolveModelFromConfig(mc: ModelConfig): Model<any> {
  const nativeQwenModel = createNativeQwenModel(mc)
  if (nativeQwenModel) {
    console.log(`[Config] Pi 原生 Qwen 模型已映射: ${nativeQwenModel.provider}/${mc.model}`)
    return nativeQwenModel
  }

  const piProvider = resolvePiProvider(mc.provider)

  // 当前锁定的 Pi 0.74 尚未登记 GLM-5.2；用同 provider 模板补齐新版能力位。
  if (piProvider === 'zai' && !piGetModel('zai' as any, mc.model as any)) {
    return createZaiCompatModel(mc)
  }

  if (piProvider) {
    // 注：实测当前 @earendil-works/pi-ai 版本的 getModel() 对未知 model id 直接返回
    // undefined，不抛错（node -e 验证过）；下面的 try/catch 是防御性写法，真正兜底判断
    // 靠 `if (model)`。两条路径都不允许"偷偷换成 models[0]"——那是一个跟用户输入的
    // model id 毫不相干的模型，用户以为在跟 A 对话实际发给了 B，是本次要消灭的断点。
    let model: Model<any> | undefined
    try {
      model = piGetModel(piProvider as any, mc.model as any)
    } catch (err: any) {
      console.warn(`[Config] Pi 模型 ${piProvider}/${mc.model} 查询抛错: ${err.message}`)
    }
    if (model) {
      console.log(`[Config] Pi 模型已映射: ${piProvider}/${mc.model}`)
      return patchPiThinkingLevels(model)
    }
    console.warn(`[Config] Pi 内置模型表没有 ${piProvider}/${mc.model}`)
    const models = piGetModels(piProvider as any)
    if (models.length > 0) {
      // 模板 + 覆盖 id：协议/baseUrl 取该 provider 任一模板（同 provider 协议一致），
      // id 强制覆盖成用户填的值——发出去的请求 model 字段仍是用户预期的那个，只是
      // Pi 内置定价/contextWindow 等元数据是模板占位值（不影响协议正确性）。
      // baseUrl 用户若显式填了也覆盖（如指向该 provider 的镜像/代理）。
      const template = models[0]
      console.log(`[Config] Pi 内置模型表缺 ${piProvider}/${mc.model}，用同 provider 模板覆盖 id 构造`)
      return { ...template, id: mc.model, baseUrl: mc.baseUrl || template.baseUrl }
    }
    // 连模板都没有：这个 provider 在 PROVIDER_MAP 里有映射，但 Pi 当前版本没注册任何
    // 该 provider 的模型（理论不可达——openai/anthropic/openrouter/google/xai/groq/
    // mistral/cerebras 在 Pi 内置表里目前都非空）。没有协议可抄，只能报错让上层
    // （testConnection/agentChat）显式暴露配置问题，而不是悄悄换成另一个协议。
    throw new Error(`Provider "${piProvider}" 在 Pi 内置模型表中没有任何模型，无法构造 "${mc.model}"`)
  }

  // 注：这里曾有一条"未映射的 provider 就试试 openrouter/{provider}/{model}"的借用分支。
  // 它命中后直接 return OpenRouter 的条目——而条目自带 baseUrl=openrouter.ai，下游取的就是
  // model.baseUrl，于是"选 DeepSeek + 填 api.deepseek.com + 填 DeepSeek 的 key"会把请求发去
  // OpenRouter（openrouter 目录里恰好有 deepseek/deepseek-chat）。2026-08-15 实证。
  // 现在 provider 只要是 Pi 目录里的 id 就直接认（上面那段），真正的 OpenRouter 用户
  // provider 本来就是 'openrouter'，这条分支再无可达场景，整条删除。

  // custom + 官方地址 + 官方模型名 → 认领 Pi 的真条目（双证据，见 resolvePiCatalogModelForEndpoint）
  const catalogModel = resolvePiCatalogModelForEndpoint(mc)
  if (catalogModel) {
    console.log(`[Config] 自定义端点认领为 Pi 目录条目: ${catalogModel.provider}/${catalogModel.id}`)
    return catalogModel
  }

  // 兜底：custom provider（或以上映射全部失败）——按 apiFormat 分流协议
  if (mc.provider === 'custom' && mc.apiFormat === 'anthropic') {
    console.log(`[Config] Pi 使用自定义 Anthropic 端点: ${mc.baseUrl} / ${mc.model}`)
    return createCustomAnthropicModel(mc)
  }
  if (mc.provider === 'custom' && mc.apiFormat === 'openai-responses') {
    console.log(`[Config] Pi 使用自定义 OpenAI Responses 端点: ${mc.baseUrl} / ${mc.model}`)
    return createCustomResponsesModel(mc)
  }
  // apiFormat undefined/'openai'（默认，逐字节不变）：OpenAI 兼容 completions 协议
  console.log(`[Config] Pi 使用自定义兼容模型: ${mc.baseUrl} / ${mc.model}`)
  return createCustomCompatModel(mc)
}


/**
 * 这份配置有没有对应的 **Pi 目录条目**（而不是我们合成的）。
 *
 * 认领路径与 buildModelFromConfig 一一对应：原生 Qwen Token Plan / Pi 认识的 provider 且模型 id
 * 精确命中 / 自定义端点的双证据认领。三条都不中就是合成条目——它的元数据是模板占位值，
 * 拿去问 Pi「这个模型支持哪几档」只会得到我们自己喂进去的答案。
 */
function piCatalogModelFor(mc: ModelConfig): Model<any> | undefined {
  const nativeQwen = createNativeQwenModel(mc)
  if (nativeQwen) return nativeQwen

  const piProvider = resolvePiProvider(mc.provider)
  if (piProvider) {
    try {
      const model = piGetModel(piProvider as any, (mc.model || '').trim() as any)
      return model ? patchPiThinkingLevels(model) : undefined
    } catch {
      return undefined
    }
  }

  return resolvePiCatalogModelForEndpoint(mc)
}

/**
 * 获取当前生效的 Pi Model 对象（薄壳，读全局）。
 */
export function getPiModel(): Model<any> {
  return buildModelFromConfig(getEffectiveModelConfig())
}

/**
 * Pi 按 provider 名查环境变量获取 API key（如 groq → GROQ_API_KEY）。
 * 此函数确保我们的 API key 被设到 Pi 期望的环境变量中。
 */
const PROVIDER_ENV_MAP: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_API_KEY',
  groq: 'GROQ_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  zai: 'ZAI_API_KEY',
  'qwen-token-plan': 'QWEN_TOKEN_PLAN_API_KEY',
  'qwen-token-plan-cn': 'QWEN_TOKEN_PLAN_CN_API_KEY',
}

function setApiKeyEnv(piProvider: string, apiKey: string): void {
  const envVar = PROVIDER_ENV_MAP[piProvider]
  if (envVar) {
    process.env[envVar] = apiKey
  }
  // 自定义兼容模型走 openai provider，确保 OPENAI_API_KEY 被设置
  if (!envVar || piProvider === 'openai') {
    process.env.OPENAI_API_KEY = apiKey
  }
}

export function ensurePiApiKey(piProvider: string): void {
  const mc = getEffectiveModelConfig()
  if (!mc.apiKey) return
  // 用户在 UI 配置的 key 总是覆盖 .env 里的旧值
  setApiKeyEnv(piProvider, mc.apiKey)
}

/**
 * 为指定 ModelConfig（不依赖全局）设置 API key 环境变量。
 * 用于自动检测等场景——临时配置不污染全局 modelConfig。
 */
export function ensurePiApiKeyFor(piProvider: string, mc: ModelConfig): void {
  if (mc.apiKey) setApiKeyEnv(piProvider, mc.apiKey)
}

/**
 * 会话级流选项注入器——"按请求显式传递"的选项统一在此拼装（pi-ai 各 provider 均为
 * options 显式值优先于环境变量/默认值）：
 * - apiKey：根治并发互踩（2026-07-21 实案面）：会话专属模型上线后，同 provider 不同 key
 *   的会话并发时，经 process.env 承载的 key 会被后建 session 覆盖，在飞请求拿错 key → 401。
 *   注入后 env 不再承重（仍设置，给未覆盖路径兜底）。
 * - cacheRetention：提示缓存保留时长，按实际发往的 pi Model 门控（见
 *   resolveCacheRetentionForModel），未命中门控时不注入、走 pi-ai 默认 'short'。
 */
export function withSessionStreamOptions<T extends (...a: any[]) => any>(streamFn: T, mc: ModelConfig): T {
  const key = mc.apiKey || undefined
  return ((model: any, context: any, options?: any) => {
    const cacheRetention = resolveCacheRetentionForModel(model)
    // OpenCode 网关按这个头做路由和前缀缓存亲和——有对话 id 就按对话给，盖掉 model.headers 里的进程级兜底
    const sessionHeaders = options?.sessionId && isOpencodeGatewayModel(model)
      ? { [OPENCODE_SESSION_HEADER]: String(options.sessionId) }
      : undefined
    if (!key && !cacheRetention && !sessionHeaders) return (streamFn as any)(model, context, options)
    return (streamFn as any)(model, context, {
      ...options,
      ...(key ? { apiKey: key } : {}),
      ...(cacheRetention !== undefined && options?.cacheRetention === undefined ? { cacheRetention } : {}),
      ...(sessionHeaders ? { headers: { ...sessionHeaders, ...options?.headers } } : {})
    })
  }) as unknown as T
}

/**
 * 无会话上下文场景（辅助路径/连接测试/GoalChecker）的思考档位决策——与主链路
 * pi-agent-service 同一口径：ModelConfig.supportsThinking 能力位优先，回落 Pi 内置
 * model.reasoning；没有「用户开关」概念，等价于主链路默认想要（'low'）。
 * 硬编码 'off' 的教训（2026-07-23 实案）：qwen3.8-max-preview 等强制思考的模型会
 * 400 拒绝 enable_thinking=false，标题生成/记忆抽取/目标判定每轮静默失败。
 */
export function resolveAuxThinkingLevel(mc: ModelConfig, model: { reasoning?: unknown }): 'low' | 'off' {
  return (mc.supportsThinking ?? !!model.reasoning) ? 'low' : 'off'
}

/**
 * 辅助路径 completeSimple 的思考调参：开思考时必须同步抬 maxTokens——
 * completions 路径 pi-ai 不自动加思考余量，reasoning token 计入 completion 预算，
 * 标题生成的 30 tokens 会在思考阶段就被截断。+2048 对齐 pi 自身 low 档思考预算
 * （simple-options adjustMaxTokensForThinking 的默认值）。
 *
 * temperature 只发给不思考的模型。OpenAI 的推理模型（gpt-5.x / 6.x）带上它就 400
 * "Unsupported parameter: 'temperature'"——2026-11-06 验收实测 gpt-6.1-sol / gpt-5.6-sol / gpt-6-luna
 * 的标题生成每轮都失败、退回截断。Anthropic 开思考时也不许改 temperature，别家推理模型多半直接忽略它，
 * 所以只要模型是推理模型、或这次要开思考，就不发。
 */
export function auxCompletionTuning(
  mc: ModelConfig,
  model: { reasoning?: unknown },
  baseMaxTokens: number,
  temperature?: number
): { reasoning: 'low' | undefined; maxTokens: number; temperature: number | undefined } {
  const thinking = resolveAuxThinkingLevel(mc, model) === 'low'
  const sendTemperature = !thinking && !model.reasoning
  return {
    reasoning: thinking ? 'low' : undefined,
    maxTokens: thinking ? baseMaxTokens + 2048 : baseMaxTokens,
    temperature: sendTemperature ? temperature : undefined
  }
}


// ---- 模型预设管理 ----

export interface ConversationModelResolution {
  config: ModelConfig
  /** 'conversation' = 命中会话专属预设；'global' = 跟随全局默认（含预设已删的回退） */
  source: 'conversation' | 'global'
  /** 会话引用的预设已被删除时回填其 id——调用方据此留日志/UI 标注，不硬报错 */
  danglingPresetId?: string
}

/**
 * 会话级模型解析：presetId 命中 → 该预设的完整配置；未设置/预设已删 → 全局 getEffectiveModelConfig。
 * 纯读取，不写任何全局状态——会话专属选择永不污染全局默认与其他会话。
 */
export function resolveConversationModelConfig(presetId?: string): ConversationModelResolution {
  if (presetId) {
    const preset = getModelPresetFull(presetId)
    if (preset) return { config: preset.config, source: 'conversation' }
    return { config: getEffectiveModelConfig(), source: 'global', danglingPresetId: presetId }
  }
  return { config: getEffectiveModelConfig(), source: 'global' }
}

export function listModelPresets(): ModelPreset[] {
  const config = loadConfig()
  return config.modelPresets || []
}

export function saveModelPreset(name: string, mc: ModelConfig): ModelPreset {
  const config = loadConfig()
  if (!config.modelPresets) config.modelPresets = []
  const id = `preset_${Date.now()}`
  const preset: ModelPreset = { id, name, providerId: findOrCreateProvider(config, mc), config: mc }
  config.modelPresets.push(preset)
  saveConfig(config)
  return preset
}

/**
 * 返回解析视图（连接字段以服务商实体为准）——所有消费方拿到的仍是完整扁平 ModelConfig。
 * 附带 builtin 标记：IPC 边界据此拒绝把内置连接信息交给渲染层（红线），
 * 主进程内部消费方（会话模型解析）不受影响。
 */
export function getModelPresetFull(id: string): (ModelPreset & { rawConfig: ModelConfig; builtin?: boolean }) | null {
  const config = loadConfig()
  const preset = (config.modelPresets || []).find(p => p.id === id)
  if (!preset) return null
  const provider = preset.providerId ? (config.modelProviders || []).find(p => p.id === preset.providerId) : undefined
  return {
    ...preset,
    config: resolvePresetConfig(preset, config),
    rawConfig: { ...preset.config },
    ...(provider?.builtin ? { builtin: true } : {})
  }
}

/** 服务商全量读取（含明文 key，供"该服务商下添加模型"预填连接字段）。builtin 拒绝返回。 */
export function getModelProviderFull(id: string): ModelProvider | null {
  const config = loadConfig()
  const provider = (config.modelProviders || []).find(p => p.id === id)
  if (!provider || provider.builtin) return null
  return { ...provider }
}

export function updateModelPreset(id: string, name: string, mc: ModelConfig): boolean {
  const config = loadConfig()
  const preset = (config.modelPresets || []).find(p => p.id === id)
  if (!preset) return false
  preset.name = name
  preset.config = mc
  // 连接字段与当前服务商不一致 → 重新挂接（找/建匹配的服务商实体），
  // 而不是改写原服务商——避免"编辑一个模型的 baseUrl"误伤同服务商的兄弟模型。
  // 比对必须与 findOrCreateProvider 用同一把尺子（整组连接字段）：两处口径一旦分叉，
  // 差集里的编辑（此前是"只改接口格式"）就会留在旧实体上，被解析视图默默覆盖回去。
  const current = preset.providerId ? (config.modelProviders || []).find(p => p.id === preset.providerId) : undefined
  if (!current || !sameProviderConnection(current, mc)) {
    preset.providerId = findOrCreateProvider(config, mc)
  }
  // 如果正在使用这个预设，同步更新 modelConfig
  if (config.activePresetId === id) {
    config.modelConfig = resolvePresetConfig(preset, config)
  }
  saveConfig(config)
  return true
}

export function deleteModelPreset(id: string): void {
  const config = loadConfig()
  const removed = (config.modelPresets || []).find(p => p.id === id)
  config.modelPresets = (config.modelPresets || []).filter(p => p.id !== id)
  if (config.activePresetId === id) {
    // 删的是正在用的：换到剩下的（先挑非内置，同设置页选中项的回落顺序）；一个不剩就连快照一起清——
    // 留着 modelConfig，getAvailableModels 会把它补录回来，删了又冒出来
    const providers = config.modelProviders || []
    const next = config.modelPresets.find(p => !providers.find(x => x.id === p.providerId)?.builtin) ?? config.modelPresets[0]
    if (next) {
      config.activePresetId = next.id
      config.modelConfig = resolvePresetConfig(next, config)
    } else {
      delete config.activePresetId
      delete config.modelConfig
    }
  }
  // 服务商名下不剩模型 → 实体连同 key 一起删（设置页本来就不显示空壳，留着只是把 key 永远存在盘上）
  if (removed?.providerId && !config.modelPresets.some(p => p.providerId === removed.providerId)) {
    config.modelProviders = (config.modelProviders || []).filter(p => p.id !== removed.providerId)
  }
  saveConfig(config)
}

export function switchToPreset(id: string): boolean {
  const config = loadConfig()
  const preset = (config.modelPresets || []).find(p => p.id === id)
  if (!preset) return false
  config.modelConfig = resolvePresetConfig(preset, config)
  config.activePresetId = id
  saveConfig(config)
  console.log(`[Config] 切换到预设: ${preset.name} (${preset.config.model})`)
  return true
}

// ---- 服务商实体 CRUD ----

/** 展示用凭证掩码：任何长度都不向 renderer/browser 暴露原字符。 */
export function maskApiKey(apiKey?: string): string {
  return apiKey ? '••••••' : ''
}

/** 服务商列表（apiKey 掩码——渲染层展示用；编辑提交走 updateModelProvider 的 patch 语义） */
export function listModelProviders(): Array<Omit<ModelProvider, 'apiKey'> & { apiKeyMasked: string; modelCount: number }> {
  const config = loadConfig()
  const presets = config.modelPresets || []
  return (config.modelProviders || []).map(p => ({
    id: p.id,
    name: p.builtin ? '内置服务' : p.name,
    provider: p.provider,
    baseUrl: p.builtin ? '' : p.baseUrl,
    apiFormat: p.apiFormat,
    thinkingFormat: p.thinkingFormat,
    thinkingBudgets: p.thinkingBudgets,
    builtin: p.builtin,
    // 短 key 下"前6+后4"会整段泄露——不足 12 位一律全遮
    apiKeyMasked: p.builtin ? '' : maskApiKey(p.apiKey),
    modelCount: presets.filter(x => x.providerId === p.id).length
  }))
}

/**
 * 更新服务商实体（换 key/换网关一处生效，旗下所有预设经解析视图自动跟随）。
 * patch.apiKey 为空串/缺省 = 保留原 key（掩码展示下用户未重输属常态）。
 * builtin 服务商拒绝编辑（红线：内置连接信息不可见亦不可改）。
 */
export function updateModelProvider(
  id: string,
  patch: {
    name?: string
    baseUrl?: string
    apiKey?: string
    apiFormat?: 'openai' | 'anthropic' | 'openai-responses' | ''
    thinkingFormat?: 'openai' | 'qwen' | 'deepseek' | 'zai' | 'auto'
    thinkingBudgets?: ThinkingBudgets | null | 'auto'
  }
): boolean {
  const config = loadConfig()
  const provider = (config.modelProviders || []).find(p => p.id === id)
  if (!provider || provider.builtin) return false
  if (patch.name?.trim()) provider.name = patch.name.trim()
  if (patch.baseUrl?.trim()) provider.baseUrl = patch.baseUrl.trim()
  if (patch.apiKey?.trim()) provider.apiKey = patch.apiKey.trim()
  if (patch.apiFormat !== undefined) {
    if (patch.apiFormat) provider.apiFormat = patch.apiFormat
    else delete provider.apiFormat
  }
  if (patch.thinkingFormat !== undefined) {
    if (patch.thinkingFormat === 'auto') delete provider.thinkingFormat
    else provider.thinkingFormat = patch.thinkingFormat
  }
  if (patch.thinkingBudgets !== undefined) {
    if (patch.thinkingBudgets === 'auto') {
      delete provider.thinkingBudgets
    } else if (patch.thinkingBudgets === null || validThinkingBudgets(patch.thinkingBudgets)) {
      provider.thinkingBudgets = patch.thinkingBudgets
    } else {
      return false
    }
  }
  // 激活预设若挂在该服务商下，同步刷新 modelConfig 快照
  const active = (config.modelPresets || []).find(p => p.id === config.activePresetId)
  if (active?.providerId === id) {
    config.modelConfig = resolvePresetConfig(active, config)
  }
  saveConfig(config)
  console.log(`[Config] 服务商已更新: ${provider.name}`)
  return true
}

/**
 * 获取所有可用模型。
 * 如果有未存为预设的 modelConfig，自动补录为真实预设。
 */
export function getAvailableModels(): Array<{ id: string; name: string; model: string; active: boolean; supportsThinking: boolean; supportsEffortDial: boolean; thinkingAlwaysOn: boolean; thinkingLevels: ThinkingLevelChoice[]; providerId?: string; providerName: string; builtin: boolean }> {
  const config = loadConfig()
  if (!config.modelPresets) config.modelPresets = []

  // 自动补录 .env 内置模型
  const envModel = process.env.OPENAI_MODEL || ''
  const envBaseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
  const envKey = process.env.OPENAI_API_KEY || ''
  if (envModel && envKey) {
    const envExists = config.modelPresets.some(p => p.config.model === envModel && p.name.includes('内置'))
    if (!envExists) {
      const id = `preset_env_${Date.now()}`
      const envConfig: ModelConfig = { provider: 'custom', baseUrl: envBaseUrl, apiKey: envKey, model: envModel }
      config.modelPresets.unshift({
        id, name: `${envModel} (内置)`,
        providerId: findOrCreateProvider(config, envConfig, { builtin: true }),
        config: envConfig
      })
      saveConfig(config)
    }
  }

  // 自动补录：modelConfig 存在但不在预设中 → 创建真实预设。
  // activePresetId 指着现存预设时 modelConfig 就是它的解析快照，不能拿预设缓存去比——
  // 服务商改过网关后缓存里的 baseUrl 是旧的，会误补出一条重复预设并把"正在用"挪过去
  const activeExists = config.modelPresets.some(p => p.id === config.activePresetId)
  if (config.modelConfig?.apiKey && !activeExists) {
    const exists = config.modelPresets.some(p =>
      p.config.model === config.modelConfig!.model && p.config.baseUrl === config.modelConfig!.baseUrl
    )
    if (!exists) {
      const id = `preset_${Date.now()}`
      const name = config.modelConfig.provider === 'custom'
        ? config.modelConfig.model
        : `${config.modelConfig.model} (${config.modelConfig.provider})`
      config.modelPresets.push({ id, name, providerId: findOrCreateProvider(config, config.modelConfig), config: config.modelConfig })
      config.activePresetId = id
      saveConfig(config)
    } else if (!config.activePresetId) {
      const match = config.modelPresets.find(p =>
        p.config.model === config.modelConfig!.model && p.config.baseUrl === config.modelConfig!.baseUrl
      )
      if (match) {
        config.activePresetId = match.id
        saveConfig(config)
      }
    }
  }

  const providers = config.modelProviders || []
  return config.modelPresets.map(p => {
    const provider = p.providerId ? providers.find(x => x.id === p.providerId) : undefined
    const builtin = !!provider?.builtin
    const resolved = resolvePresetConfig(p, config)
    return {
      id: p.id,
      // 红线：内置模型的名称/连接信息不暴露——列表统一显示"内置模型"
      name: builtin ? '内置模型' : p.name,
      model: builtin ? '内置模型' : p.config.model,
      active: p.id === config.activePresetId,
      // 会话专属模型场景 renderer 需按所选预设算 thinking 图标的显隐，不能只看全局能力位
      supportsThinking: !!resolved.supportsThinking,
      // 同理：档位菜单显隐也按所选预设的方言推导
      supportsEffortDial: supportsEffortDial(resolved),
      // 思考关不掉的模型（GLM-5.3、grok-4 系）不给"关闭思考"那一行——它是个假开关
      thinkingAlwaysOn: thinkingCannotBeDisabled(resolved),
      // 菜单画哪几档也由主进程按 Pi 的档位表算（GLM-5.3 是 low/high/max，没有"中"）
      thinkingLevels: resolveThinkingLevels(resolved),
      providerId: p.providerId,
      // 空串留给 renderer 走 t('chat.modelControl.ungrouped') 本地化兜底（ModelControl 已按 group || fallback 处理）
      providerName: builtin ? '内置服务' : (provider?.name || ''),
      builtin
    }
  })
}

// ---- 自动记忆配置 ----

/**
 * 记忆总开关。默认**关闭**（opt-in）：召回目前是把整份索引无差别塞进每轮提示词，
 * 相关性挑选函数 findRelevantMemories 写好却从未接入，抽取质量也有已登记的污染实案。
 * 在这些打磨完成前不默认开启；已有记忆文件一律保留，用户在设置里可随时开回来。
 */
export function isAutoMemoryEnabled(): boolean {
  const config = loadConfig()
  return config.autoMemoryEnabled === true
}

export function setAutoMemoryEnabled(enabled: boolean): void {
  const config = loadConfig()
  config.autoMemoryEnabled = enabled
  saveConfig(config)
  console.log(`[Config] 自动记忆: ${enabled ? '已开启' : '已关闭'}`)
}

// ---- 工作目录管理 ----
let workingDir: string | null = null

export function getWorkingDir(): string {
  if (workingDir) return workingDir
  // 从 ~/.openpipal/config.json 读取
  try {
    if (existsSync(CONFIG_PATH)) {
      const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
      const configuredWorkingDir = typeof config.workingDir === 'string' ? config.workingDir : ''
      if (configuredWorkingDir) {
        workingDir = configuredWorkingDir
        return configuredWorkingDir
      }
    }
  } catch {
    // 配置缺失或损坏时保持默认工作目录。
  }
  return join(homedir(), 'Documents')
}

/**
 * 用户在设置里明确选的默认工作目录；没选返回 undefined。
 * 不像 getWorkingDir 那样回落到 ~/Documents——那个回落是沙箱根与安全层的历史默认；
 * 对话在哪干活的默认另有一套（resolveDefaultWorkingDir：会话选的 > Pal 的 > 这里 > ~/.openpipal/workspace）。
 */
export function getConfiguredWorkingDir(): string | undefined {
  if (workingDir) return workingDir
  try {
    if (!existsSync(CONFIG_PATH)) return undefined
    const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
    return typeof config.workingDir === 'string' && config.workingDir ? config.workingDir : undefined
  } catch {
    return undefined
  }
}

/** 设置页「恢复默认」：删掉配置项，回到 App 自己的默认 */
export function clearWorkingDir(): void {
  workingDir = null
  try {
    if (!existsSync(CONFIG_PATH)) return
    const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
    delete config.workingDir
    writeConfigFile(config)
  } catch (err) {
    console.error('[Config] 清除工作目录失败:', err)
  }
}

export function setWorkingDir(dir: string): void {
  workingDir = dir
  // 持久化
  try {
    let config: any = {}
    if (existsSync(CONFIG_PATH)) {
      config = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
    }
    config.workingDir = dir
    writeConfigFile(config)
  } catch (err) {
    console.error('[Config] 保存工作目录失败:', err)
  }
}
