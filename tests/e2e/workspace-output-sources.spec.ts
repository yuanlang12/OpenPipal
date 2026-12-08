import { expect, test, type Page } from '@playwright/test'
import { bootstrapChat } from './helpers'

/**
 * 侧边面板（一条标签栏）与全局作品的边界：
 * - 面板空着时摆「+」那张菜单；成果 / 文件 / 浏览器 / 资料都从它（或 ⇧⌘ 快捷键）开成一页；
 * - 成果页、资料页只看本会话的交付物和用户输入；
 * - 跨会话文件只在用户主动打开“作品”时加载。
 */
const MOCK_API = `
window.__mockBus = {
  listeners: {},
  on(event, fn) { (this.listeners[event] ||= []).push(fn); return () => { this.listeners[event] = this.listeners[event].filter(f => f !== fn); }; }
};
window.__mockCalls = [];
window.__conversationList = [];
window.__conversationMessages = {};
const ROLE = { name: 'general', displayName: '通用助手', icon: '✦' };
window.api = {
  getLocaleState: async () => ({ preference: 'zh-CN', locale: 'zh-CN' }),
  sendChat: (...args) => window.__mockCalls.push({ method: 'sendChat', args }),
  abortChat: () => {},
  onStreamChunk: () => () => {}, onStreamEnd: () => () => {}, onTextFlush: () => () => {},
  onThinking: () => () => {}, onThinkingEnd: () => () => {},
  onToolStart: () => () => {}, onToolProgress: () => () => {}, onToolEnd: () => () => {},
  onAskUser: () => () => {}, onQuestionsV2: () => () => {}, onQuestionsV2Delta: () => () => {},
  onArtifact: () => () => {}, onArtifactDelta: () => () => {}, onArtifactUpdate: () => () => {},
  onVisualizer: () => () => {}, onVisualizerDelta: () => () => {}, onMcpAppInline: () => () => {},
  onTargetStatus: () => () => {}, onAppChanged: () => () => {}, onMemoryUpdated: () => () => {},
  onPermissionRequest: () => () => {},
  getRoleInitState: async () => ({ hasRole: true, role: ROLE }),
  getAllRoles: async () => [ROLE], getCurrentRole: async () => ROLE, switchRole: async () => ROLE,
  listConversations: async () => window.__conversationList,
  createConversation: async (role) => ({ id: 'current-conversation', title: '当前任务', role, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 }),
  getConversationMessages: async (id) => window.__conversationMessages[id] || [],
  replaceMessages: async () => {}, appendMessages: async () => {}, updateConversationConfig: async () => ({ ok: true }),
  deleteConversation: async () => {}, clearSessionApprovals: async () => {},
  getAppSettings: async () => ({ detected: [], disabled: [], browsers: [] }), setDisabledApps: async () => {},
  getModelConfig: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }),
  getModelConfigFull: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }),
  getAvailableModels: async () => [], hasApiKey: async () => ({ hasKey: true }),
  getRealtimeConfig: async () => ({ url: '', model: '', hasKey: false }),
  onRealtimeEvent: () => () => {}, onRealtimeState: () => () => {},
  listSkills: async () => [], listAgentTemplates: async () => [], listAgentWorkspaces: async () => [],
  listTasks: async () => [], getOnboardingStatus: async () => ({ completed: true }), setOnboardingCompleted: async () => {},
  listArtifactHistory: async () => [{
    id: 'older-artifact', type: 'html', title: '旧报告', conversationId: 'older-conversation',
    conversationTitle: '另一个任务', updatedAt: 1_710_000_000_000
  }],
  listOutputHistory: async () => [{
    name: 'Agent-in QE 季度汇报 PPT.pptx', path: '/tmp/agent-qe.pptx', size: 1024,
    updatedAt: 1_710_000_100_000, ext: 'pptx', scope: 'agent', workspaceId: 'qe', workspaceName: '汇报 Agent'
  }],
  listAgentOutputs: async () => { window.__mockCalls.push({ method: 'listAgentOutputs' }); return []; },
  listAssetsTree: async () => { window.__mockCalls.push({ method: 'listAssetsTree' }); return {}; },
  readUploadAsset: async () => ({ base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlPbQAAAABJRU5ErkJggg==', mime: 'image/png' }),
  listSources: async () => [], getRolePreflow: async () => null,
  getDefaultWorkingDir: async () => ({ configured: null, effective: '/tmp/ux-work' }),
  getDirTree: async (dir) => { window.__mockCalls.push({ method: 'getDirTree', args: [dir] }); return { tree: { name: 'ux-work', path: dir, kind: 'folder', children: [
    { name: '草稿', path: dir + '/草稿', kind: 'folder', children: [] },
    { name: '周报.md', path: dir + '/周报.md', kind: 'file', ext: 'md', size: 12 }
  ] } }; },
  watchWorkspaceStart: async () => ({ ok: true }), watchWorkspaceStop: async () => ({ ok: true }), onWorkspaceChanged: () => () => {},
  saveArtifact: async (_cid, artifact) => ({ ok: true, ref: { id: artifact.id, type: artifact.type, title: artifact.title, path: '' } })
};
`

test.use({ viewport: { width: 1200, height: 800 } })

async function setupCurrentConversation(page: Page): Promise<void> {
  await page.addInitScript({ content: MOCK_API })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  await bootstrapChat(page, {
    role: 'general',
    messages: [{
      id: 'user-source',
      role: 'user',
      content: '请根据这份作业给建议',
      timestamp: 1_710_000_200_000,
      fileAttachments: [{ fileName: '学生作业.pdf', fileType: 'pdf', sizeBytes: 42, path: '/tmp/student-homework.pdf' }],
      imagePaths: ['uploads/pasted-homework.png']
    }, {
      id: 'tool-artifact',
      role: 'tool',
      content: '',
      toolName: 'create_artifact',
      toolArgs: '{}',
      timestamp: 1_710_000_300_000,
      artifactRef: { id: 'current-artifact', type: 'html', title: '当前会话作品' }
    }]
  })

  await page.evaluate(() => {
    const artifactStore = (window as any).__artifactStore
    artifactStore.getState().addArtifact({
      id: 'current-artifact', type: 'html', title: '当前会话作品', content: '<main>ok</main>',
      messageId: 'assistant-artifact', createdAt: 1_710_000_300_000, rehydrated: true
    })
    const workspace = (window as any).__workspaceStore.getState()
    workspace.setCurrentConversationId('current-conversation')
    workspace.clearAllTabs()
  })
}

test('侧边面板空着时摆菜单，开成果 / 资料只看当前会话，跨会话历史仅在作品中出现', async ({ page }) => {
  await setupCurrentConversation(page)

  // 标题栏只剩一个面板开关（以前旁边还有一个文件面板开关）
  await page.getByTestId('titlebar-panel-toggle').click()
  const empty = page.getByTestId('workspace-launch-empty')
  await expect(empty).toBeVisible()
  await expect(empty.getByRole('menuitem')).toHaveText([/成果/, /文件/, /浏览器/, /资料/])
  await expect(page.getByTestId('files-panel')).toHaveCount(0)

  await empty.getByTestId('workspace-launch-outputs').click()
  const outputs = page.getByTestId('workspace-outputs')
  await expect(outputs.getByText('当前会话作品', { exact: true })).toBeVisible()

  await page.getByTestId('workspace-add-btn').click()
  await page.getByTestId('workspace-launch-menu').getByTestId('workspace-launch-sources').click()
  await expect(page.getByTestId('workspace-launch-menu')).toHaveCount(0)
  await expect(page.getByTestId('workspace-tab')).toHaveText([/成果/, /资料/])
  await expect(page.getByRole('button', { name: '学生作业.pdf', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '图片 1', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '资产', exact: true })).toHaveCount(0)
  await expect(page.getByText('Agent-in QE 季度汇报 PPT.pptx', { exact: true })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).__mockCalls.filter((call: any) => call.method === 'listAgentOutputs').length)).toBe(0)
  await expect.poll(() => page.evaluate(() => (window as any).__mockCalls.filter((call: any) => call.method === 'listAssetsTree').length)).toBe(0)

  await page.getByRole('button', { name: '作品', exact: true }).click()
  await expect(page.getByTestId('output-center')).toBeVisible()
  await expect(page.getByText('旧报告', { exact: true })).toBeVisible()
  await expect(page.getByText('Agent-in QE 季度汇报 PPT.pptx', { exact: true })).toBeVisible()

  await page.getByTestId('output-center-search').fill('Agent-in QE')
  await expect(page.getByText('Agent-in QE 季度汇报 PPT.pptx', { exact: true })).toBeVisible()
  await expect(page.getByText('旧报告', { exact: true })).toHaveCount(0)
})

test('文件 / 浏览器从快捷键开成一页，同一样只开一页，全关后回到菜单', async ({ page }) => {
  await setupCurrentConversation(page)

  // ⇧⌘F：面板没开也会打开，文件页列的是这条对话的工作目录
  await page.keyboard.press('Meta+Shift+KeyF')
  const files = page.getByTestId('workspace-files')
  await expect(files.getByText('周报.md', { exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as any).__mockCalls.find((call: any) => call.method === 'getDirTree')?.args[0])).toBe('/tmp/ux-work')

  // 再按一次不会多开一页；⇧⌘B 开一页空白浏览器，地址栏等你输
  await page.keyboard.press('Meta+Shift+KeyF')
  await page.keyboard.press('Meta+Shift+KeyB')
  await expect(page.getByTestId('workspace-tab')).toHaveText([/文件/, /浏览器/])
  await expect(page.getByTestId('workspace-browser-blank')).toBeVisible()
  await expect(page.getByTestId('workspace-browser-address')).toBeFocused()

  for (let i = 0; i < 2; i += 1) await page.getByTestId('workspace-tab-close').first().click()
  await expect(page.getByTestId('workspace-launch-empty')).toBeVisible()
})
