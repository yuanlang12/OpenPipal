/**
 * W5 工作流 UX 轻件 E2E — 用户可见交付物
 *
 * 覆盖(契约 A 展示半 + 契约 C 分享按钮半):
 *   T1 todos artifact(type='todos') → ArtifactTab 渲染勾选清单:
 *      done/total 计数 + 三态图标(completed/in_progress/pending)+ 各项文本;
 *      todos 无可分享格式 → share-btn 不渲染。
 *   T1b todos 全部完成 → artifact + tab 自动退场，工具记录留在对话；同 id 再启用可重新打开。
 *   T2 document artifact → share-btn 可见,点击 → 路由到 exportArtifactPdf(PDF)+ toast。
 *   T3 design-system artifact → share-btn 可见,点击 → 路由到 exportZip,
 *      从 getMemoryConfig().globalDir 派生 .openpipal 基路径拼出 design-systems/<name> 绝对路径。
 *   T4 code artifact → share-btn 可见(路由到源文件下载)。
 *   T5 questions artifact → share-btn 不渲染(loop-break 类型无分享格式)。
 *
 * Mock 策略同 pdf-export-btn.spec.ts / ds-gallery.spec.ts:精简 window.api mock +
 * __mockBus.emit('artifact', '', ...)。按钮可见性只依赖同步的 data.type,不需要 iframe 内渲染。
 * 每个 test 单独 setup + 只 emit 一个 artifact → 只有一个 ArtifactTab 挂载,避免多 share-btn 破坏 strict 定位。
 */

import { test, expect, Page } from '@playwright/test'

test.use({ viewport: { width: 1200, height: 800 } })

const ARTIFACTS_DIR = 'tests/artifacts/w5-workflow-ux'

const MOCK_API = `
window.__mockBus = {
  listeners: {},
  on(event, fn) { (this.listeners[event] ||= []).push(fn); return () => { this.listeners[event] = this.listeners[event].filter(f => f !== fn); }; },
  emit(event, ...args) { (this.listeners[event] || []).forEach(fn => fn(...args)); }
};
window.__mockCalls = [];
const DESIGN_ROLE = { name: 'design', displayName: '设计助手', icon: '🎨' };
const DS_MANIFEST = { name: 'wildcreek', title: 'Wildcreek', description: '', path: '/Users/tester/.openpipal/design-systems/wildcreek', groups: [], kits: [] };
window.api = {
  getLocaleState: async () => ({ preference: 'zh-CN', locale: 'zh-CN' }),
  sendChat: () => {},
  abortChat: () => {},
  onStreamChunk: (cb) => window.__mockBus.on('stream-chunk', cb),
  onStreamEnd: (cb) => window.__mockBus.on('stream-end', cb),
  onTextFlush: (cb) => window.__mockBus.on('text-flush', cb),
  onToolStart: (cb) => window.__mockBus.on('tool-start', cb),
  onToolEnd: (cb) => window.__mockBus.on('tool-end', cb),
  onAskUser: (cb) => window.__mockBus.on('ask-user', cb),
  onArtifact: (cb) => window.__mockBus.on('artifact', cb),
  onArtifactDelta: (cb) => window.__mockBus.on('artifact-delta', cb),
  onArtifactUpdate: (cb) => window.__mockBus.on('artifact-update', cb),
  onVisualizer: (cb) => window.__mockBus.on('visualizer', cb),
  onVisualizerDelta: (cb) => window.__mockBus.on('visualizer-delta', cb),
  onQuestionsV2Delta: (cb) => window.__mockBus.on('questions-v2-delta', cb),
  onTargetStatus: (cb) => window.__mockBus.on('target-status', cb),
  onAppChanged: (cb) => window.__mockBus.on('app-changed', cb),
  pasteToTarget: async () => ({ success: true }),
  getRoleInitState: async () => ({ hasRole: true, role: DESIGN_ROLE }),
  getAllRoles: async () => [DESIGN_ROLE],
  getCurrentRole: async () => DESIGN_ROLE,
  switchRole: async () => DESIGN_ROLE,
  listConversations: async () => [],
  createConversation: async (role) => ({ id: 'mock-conv', title: '新对话', role, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 }),
  getConversationMessages: async () => [],
  replaceMessages: async () => {},
  appendMessages: async () => {},
  deleteConversation: async () => {},
  getAppSettings: async () => ({ detected: [], disabled: [], browsers: [] }),
  setDisabledApps: async () => {},
  isCustomConfig: async () => ({ isCustom: false }),
  getAvailableModels: async () => [],
  getModelConfig: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }),
  getModelConfigFull: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }),
  saveModelConfig: async () => {},
  testConnection: async () => ({ ok: true, model: 'gpt-4o' }),
  getProviders: async () => ({}),
  clearModelConfig: async () => {},
  getRealtimeConfig: async () => ({ provider: 'openai', url: '', model: '', deployment: '', apiVersion: '', voice: 'alloy', hasKey: false }),
  startRealtime: async () => ({ success: false }),
  stopRealtime: () => {},
  sendRealtimeEvent: () => {},
  onRealtimeEvent: () => () => {},
  onRealtimeState: () => () => {},
  listAssetsTree: async () => ({ brand: [], refs: [], docs: [], kits: [] }),
  saveArtifact: async (cid, art) => ({ ok: true, ref: { id: art.id } }),
  getDesignSystemManifest: async (name) => (name === 'wildcreek' ? DS_MANIFEST : null),
  getMemoryConfig: async () => ({ globalDir: '/Users/tester/.openpipal/memory/global' }),
  // 钉死契约:exportArtifactPdf(title, content) / exportZip(sourceDir, outName)
  exportArtifactPdf: async (title, content) => {
    window.__mockCalls.push({ method: 'exportArtifactPdf', title, contentLen: (content || '').length });
    return { ok: true, path: '/Users/tester/.openpipal/outputs/' + title + '.pdf' };
  },
  exportZip: async (sourceDir, outName) => {
    window.__mockCalls.push({ method: 'exportZip', sourceDir, outName });
    return { ok: true, path: '/Users/tester/.openpipal/outputs/' + outName + '.zip' };
  },
};
`

async function setup(page: Page): Promise<void> {
  await page.addInitScript({ content: MOCK_API })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  await page.evaluate(() => {
    ;(window as any).__chatStore?.setState?.({ activeConversationId: 'mock-conv' })
  })
}

async function emitArtifact(
  page: Page,
  artifact: { id: string; type: string; title: string; content: string; language?: string }
): Promise<void> {
  await page.evaluate(
    ({ artifact }) => (window as any).__mockBus.emit('artifact', '', artifact),
    { artifact }
  )
  await page.waitForTimeout(300)
}

const TODOS_CONTENT = JSON.stringify({
  todos: [
    { content: '收集需求', status: 'completed' },
    { content: '出设计方案', status: 'in_progress' },
    { content: '交付验收', status: 'pending' }
  ]
})

test.describe('W5 工作流 UX 轻件', () => {
  // 2026-11-18 起：AI 列的计划（update_todos）不再是工作区里的一个标签页，而是对话里这一轮过程最上面的一块。
  // 理由：长任务里它才是「做到哪了」的答案，该在对话里；另开标签页会把右边的面板顶出来，窄窗下把对话挤没。
  const planUpdate = (page: Page, done: number): Promise<void> => page.evaluate((doneCount) => {
    const names = ['收集需求', '出设计方案', '交付验收']
    const todos = names.map((content, index) => ({ content, status: index < doneCount ? 'completed' : index === doneCount ? 'in_progress' : 'pending' }))
    const glyph = (status: string): string => status === 'completed' ? '☑' : status === 'in_progress' ? '◐' : '☐'
    const bus = (window as unknown as { __mockBus: { emit: (...args: unknown[]) => void } }).__mockBus
    bus.emit('tool-start', '', 'update_todos')
    bus.emit('tool-end', '', 'update_todos', undefined, undefined, `任务清单已更新（${doneCount}/3 完成）：\n${todos.map(todo => `${glyph(todo.status)} ${todo.content}`).join('\n')}`)
    bus.emit('artifact', '', { id: 'todos-mock-conv', type: 'todos', title: '任务清单', content: JSON.stringify({ todos }) })
  }, done)
  const startTurn = (page: Page, text: string): Promise<void> => page.evaluate((content) => {
    const store = (window as unknown as { __chatStore: { getState(): { messages: unknown[] }; setState(patch: Record<string, unknown>): void } }).__chatStore
    store.setState({ messages: [...store.getState().messages, { id: `u-${Date.now()}`, role: 'user', content, timestamp: Date.now() }], isStreaming: true })
  }, text)

  test('T1 AI 列的计划在执行中钉在输入框上方（计数 + 三态），不另开标签页', async ({ page }) => {
    await setup(page)
    await startTurn(page, '做一个方案')
    await planUpdate(page, 1)

    const plan = page.getByTestId('plan-strip')
    await expect(plan).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('plan-strip-text')).toHaveText('出设计方案')
    await page.getByTestId('plan-strip-toggle').click()
    // done/total 计数:1 个 completed / 共 3
    await expect(plan).toHaveAttribute('data-done', '1')
    await expect(plan).toHaveAttribute('data-total', '3')
    // 三项文本全渲染，三态各一
    await expect(plan.locator('[data-status="completed"]')).toHaveText('收集需求')
    await expect(plan.locator('[data-status="in_progress"]')).toHaveText('出设计方案')
    await expect(plan.locator('[data-status="pending"]')).toHaveText('交付验收')
    // 更新计划的那次调用不占一行；也没有顶出一个标签页
    await expect(page.getByTestId('chat-scroll').getByText('更新任务清单')).toHaveCount(0)
    await expect(page.getByTestId('artifact-todos')).toHaveCount(0)
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
    await expect(page.getByTestId('share-btn')).toHaveCount(0)

    await page.screenshot({ path: `${ARTIFACTS_DIR}/t1-todos-checklist.png`, fullPage: true })
  })

  test('T1b 计划全部完成后不占台面，对话记录保留；点开过程有一句「全部完成」；下一轮再列计划照常出现', async ({ page }) => {
    await setup(page)
    await startTurn(page, '做一个方案')
    await planUpdate(page, 1)
    await expect(page.getByTestId('plan-strip')).toBeVisible()

    await planUpdate(page, 3)
    await page.evaluate(() => (window as unknown as { __mockBus: { emit: (...args: unknown[]) => void } }).__mockBus.emit('stream-end', ''))
    // 做完了、计划也做完了：台面上不留计划，输入框上方那一行也走了
    await expect(page.getByTestId('plan-strip')).toHaveCount(0)
    await expect(page.getByTestId('process-plan')).toHaveCount(0)
    await expect(page.getByTestId('process-plan-unfinished')).toHaveCount(0)
    const retainedToolRecord = await page.evaluate(() => {
      const chatWindow = window as unknown as {
        __chatStore?: { getState?: () => { messages?: Array<{ toolName?: string; content?: string }> } }
      }
      const messages = chatWindow.__chatStore?.getState?.().messages || []
      return messages.some((message) =>
        message.toolName === 'update_todos' && message.content?.includes('3/3 完成')
      )
    })
    expect(retainedToolRecord).toBe(true)
    // 点开过程：一句「计划 3 项全部完成」
    await page.getByTestId('process-group-toggle').last().click()
    await expect(page.getByTestId('process-digest')).toContainText('计划 3 项全部完成')

    // 同一条对话开始新的一轮、又列了计划：计划条照常出现（不会被上一轮「做完了」的状态吞掉）
    await startTurn(page, '再做一版')
    await planUpdate(page, 0)
    const plan = page.getByTestId('plan-strip')
    await expect(plan).toBeVisible()
    await expect(plan).toHaveAttribute('data-done', '0')
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
  })

  test('T2 document artifact → share-btn 可见,点击路由到 PDF', async ({ page }) => {
    await setup(page)
    await emitArtifact(page, { id: 'doc-1', type: 'document', title: 'Report', content: '# Heading\n\nBody.' })

    const share = page.getByTestId('share-btn')
    await expect(share).toBeVisible({ timeout: 5000 })

    await share.click()
    // 文档 → PDF:落 toast + 调 exportArtifactPdf
    await expect(page.getByTestId('dc-export-msg')).toContainText('已导出 PDF', { timeout: 5000 })
    const calls = await page.evaluate(() => (window as any).__mockCalls)
    const pdf = calls.filter((c: any) => c.method === 'exportArtifactPdf')
    expect(pdf.length).toBe(1)
    expect(pdf[0].title).toBe('Report')
    // document 未路由到 zip
    expect(calls.filter((c: any) => c.method === 'exportZip').length).toBe(0)

    await page.screenshot({ path: `${ARTIFACTS_DIR}/t2-document-share-pdf.png`, fullPage: true })
  })

  test('T3 design-system artifact → share-btn 点击路由到 exportZip(派生绝对路径)', async ({ page }) => {
    await setup(page)
    await emitArtifact(page, { id: 'ds-1', type: 'design-system', title: 'Wildcreek', content: JSON.stringify({ name: 'wildcreek' }) })

    const share = page.getByTestId('share-btn')
    await expect(share).toBeVisible({ timeout: 5000 })

    await share.click()
    await expect(page.getByTestId('dc-export-msg')).toContainText('已打包分享', { timeout: 5000 })

    const calls = await page.evaluate(() => (window as any).__mockCalls)
    const zip = calls.filter((c: any) => c.method === 'exportZip')
    expect(zip.length).toBe(1)
    // globalDir=/Users/tester/.openpipal/memory/global → base=/Users/tester/.openpipal
    expect(zip[0].sourceDir).toBe('/Users/tester/.openpipal/design-systems/wildcreek')
    expect(zip[0].outName).toBe('wildcreek')
    // design-system 未路由到 PDF
    expect(calls.filter((c: any) => c.method === 'exportArtifactPdf').length).toBe(0)

    await page.screenshot({ path: `${ARTIFACTS_DIR}/t3-design-system-share-zip.png`, fullPage: true })
  })

  test('T4 code artifact → share-btn 可见(源文件下载路由)', async ({ page }) => {
    await setup(page)
    await emitArtifact(page, { id: 'code-1', type: 'code', title: 'script.js', content: 'const x = 1', language: 'javascript' })

    // code 不在排除集 → share-btn 显示(点击走 Blob 源文件下载)
    await expect(page.getByTestId('share-btn')).toBeVisible({ timeout: 5000 })

    await page.screenshot({ path: `${ARTIFACTS_DIR}/t4-code-share.png`, fullPage: true })
  })

  test('T5 questions artifact → 无 share-btn(loop-break 类型无分享格式)', async ({ page }) => {
    await setup(page)
    await emitArtifact(page, {
      id: 'q-1',
      type: 'questions',
      title: '几个问题',
      content: JSON.stringify({ title: '几个问题', questions: [{ id: 'a', kind: 'freeform', title: 'x' }] })
    })

    // ArtifactTab 已挂载(questions 渲染分支),但 share-btn 不应出现
    await expect(page.getByTestId('share-btn')).toHaveCount(0)

    await page.screenshot({ path: `${ARTIFACTS_DIR}/t5-questions-no-share.png`, fullPage: true })
  })
})
