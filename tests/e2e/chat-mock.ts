import type { Page } from '@playwright/test'
import { bootstrapChat } from './helpers'

/**
 * 对话页用例共用的假主进程（window.api）：事件都从 __mockBus 进来，走真实的 store 处理路径；
 * 发出去的调用记在 __mockCalls 里。会话 id 固定是 CHAT_MOCK_CONVERSATION。
 * needs-you-dock.spec.ts / long-task-flow.spec.ts 用它——以前每个 spec 各抄一份，改一个通道要改好几处。
 */
export const CHAT_MOCK_CONVERSATION = 'needs-conv'

export const CHAT_MOCK_API = `
window.__mockBus = {
  listeners: {},
  on(event, fn) { (this.listeners[event] ||= []).push(fn); return () => { this.listeners[event] = this.listeners[event].filter(f => f !== fn); }; },
  emit(event, ...args) { (this.listeners[event] || []).forEach(fn => fn(...args)); }
};
window.__mockCalls = [];
const ROLE = { name: 'general', displayName: '通用助手', icon: '✨' };
window.api = {
  getLocaleState: async () => ({ preference: 'zh-CN', locale: 'zh-CN' }),
  sendChat: (...args) => window.__mockCalls.push({ method: 'sendChat', args }),
  abortChat: () => {}, steerChat: async () => ({ ok: true }), queueChat: async () => ({ ok: true }),
  respondPermissionInline: (...args) => window.__mockCalls.push({ method: 'respondPermissionInline', args }),
  respondPermission: (...args) => window.__mockCalls.push({ method: 'respondPermission', args }),
  onStreamChunk: (cb) => window.__mockBus.on('stream-chunk', cb),
  onStreamEnd: (cb) => window.__mockBus.on('stream-end', cb),
  onTextFlush: (cb) => window.__mockBus.on('text-flush', cb),
  onThinking: (cb) => window.__mockBus.on('thinking', cb),
  onThinkingEnd: (cb) => window.__mockBus.on('thinking-end', cb),
  onToolStart: (cb) => window.__mockBus.on('tool-start', cb),
  onToolProgress: (cb) => window.__mockBus.on('tool-progress', cb),
  onToolEnd: (cb) => window.__mockBus.on('tool-end', cb),
  onAskUser: (cb) => window.__mockBus.on('ask-user', cb),
  onQuestionsV2: (cb) => window.__mockBus.on('questions-v2', cb),
  onQuestionsV2Delta: (cb) => window.__mockBus.on('questions-v2-delta', cb),
  onArtifact: (cb) => window.__mockBus.on('artifact', cb),
  onArtifactDelta: (cb) => window.__mockBus.on('artifact-delta', cb),
  onArtifactUpdate: (cb) => window.__mockBus.on('artifact-update', cb),
  onVisualizer: (cb) => window.__mockBus.on('visualizer', cb),
  onVisualizerDelta: (cb) => window.__mockBus.on('visualizer-delta', cb),
  onMcpAppInline: (cb) => window.__mockBus.on('mcp-app-inline', cb),
  onTargetStatus: (cb) => window.__mockBus.on('target-status', cb),
  onAppChanged: (cb) => window.__mockBus.on('app-changed', cb),
  onMemoryUpdated: (cb) => window.__mockBus.on('memory-updated', cb),
  onPermissionRequest: (cb) => window.__mockBus.on('permission-request', cb),
  onPermissionRequestInline: (cb) => window.__mockBus.on('permission-inline', cb),
  onPermissionSettledInline: (cb) => window.__mockBus.on('permission-settled', cb),
  pasteToTarget: async () => ({ success: true }),
  hasApiKey: async () => ({ hasKey: true }),
  getRoleInitState: async () => ({ hasRole: true, role: ROLE }),
  getAllRoles: async () => [ROLE],
  getCurrentRole: async () => ROLE,
  switchRole: async () => ROLE,
  listConversations: async () => [],
  createConversation: async (role) => ({ id: 'needs-conv', title: '需要你', role, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 }),
  getConversationMessages: async () => [],
  replaceMessages: async () => {},
  appendMessages: async () => {},
  updateConversationConfig: async () => ({ ok: true }),
  deleteConversation: async () => {},
  saveArtifact: async (_cid, artifact) => ({ ok: true, ref: { id: artifact.id, type: artifact.type, title: artifact.title, path: '/tmp/' + artifact.id } }),
  loadArtifact: async () => null,
  getAppSettings: async () => ({ detected: [], disabled: [], browsers: [] }),
  setDisabledApps: async () => {},
  isCustomConfig: async () => ({ isCustom: false }),
  getAvailableModels: async () => [],
  getModelConfig: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }),
  getModelConfigFull: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }),
  saveModelConfig: async () => {},
  testConnection: async () => ({ ok: true }),
  getProviders: async () => ({}),
  clearModelConfig: async () => {},
  listSkills: async () => [],
  listWorkspaces: async () => [],
  listAgentTemplates: async () => [],
  getOnboardingStatus: async () => ({ completed: true }),
  setOnboardingCompleted: async () => {},
  getRealtimeConfig: async () => ({ provider: 'openai', url: '', model: '', deployment: '', apiVersion: '', voice: 'alloy', hasKey: false }),
};
`


/** 起一条对话并塞进初始消息（默认只有一条用户消息） */
export async function setupChat(page: Page, messages?: unknown[]): Promise<void> {
  await page.addInitScript({ content: CHAT_MOCK_API })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  await bootstrapChat(page, {
    role: 'general',
    messages: (messages as any[]) ?? [{ id: 'u1', role: 'user', content: '帮我把这学期的家长会通知做出来', timestamp: Date.now() - 5_000 }]
  })
}

/** 模拟主进程推来一个事件 */
export const emitMain = (page: Page, event: string, ...args: unknown[]): Promise<void> =>
  page.evaluate(([name, payload]) => { (window as any).__mockBus.emit(name, ...(payload as unknown[])) }, [event, args] as const)

/** 发给模型的消息（sendChat 的参数，JSON 字符串） */
export const sentTexts = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as any).__mockCalls.filter((c: any) => c.method === 'sendChat').map((c: any) => JSON.stringify(c.args)))
