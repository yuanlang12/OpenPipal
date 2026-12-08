import { expect, test, type Page } from '@playwright/test'
import { bootstrapChat } from './helpers'

/**
 * questions_v2 的真实 renderer 链路：IPC 终态事件 → pending 配置 → 右侧面板里的问卷页（全部题目一起摆出来）。
 * 这里不 mock 问卷页本身，避免“状态已保存但题目没有重新装回界面”再次漏测。
 * 2026-11-21 所有者定：复杂的对齐（questions_v2）要整页的地方，回到面板里；输入框上方那张卡只留给 ask_user 和权限，
 * 问卷不在眼前时（窄窗 / 面板被关）那里留一行入口。
 */
const MOCK_API = `
window.__mockBus = {
  listeners: {},
  on(event, fn) { (this.listeners[event] ||= []).push(fn); return () => { this.listeners[event] = this.listeners[event].filter(f => f !== fn); }; },
  emit(event, ...args) { (this.listeners[event] || []).forEach(fn => fn(...args)); }
};
window.__conversationList = [];
window.__conversationMessages = {};
window.__mockCalls = [];
const ROLE = { name: 'learner', displayName: '学习助手', icon: '📖' };
window.api = {
  sendChat: (...args) => window.__mockCalls.push({ method: 'sendChat', args }),
  abortChat: () => {},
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
  pasteToTarget: async () => ({ success: true }),
  getRoleInitState: async () => ({ hasRole: true, role: ROLE }),
  getAllRoles: async () => [ROLE],
  getCurrentRole: async () => ROLE,
  switchRole: async () => ROLE,
  listConversations: async () => window.__conversationList,
  createConversation: async (role) => ({ id: 'mock-conv', title: '问卷测试', role, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 }),
  getConversationMessages: async (id) => window.__conversationMessages[id] || [],
  replaceMessages: async () => {},
  appendMessages: async () => {},
  updateConversationConfig: async (...args) => { window.__mockCalls.push({ method: 'updateConversationConfig', args }); return { ok: true }; },
  deleteConversation: async () => {},
  saveArtifact: async (_cid, artifact) => ({ ok: true, ref: { id: artifact.id, type: artifact.type, title: artifact.title, path: '' } }),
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

test.use({ viewport: { width: 1200, height: 800 } })

async function setupChat(page: Page): Promise<void> {
  await page.addInitScript({ content: MOCK_API })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  await bootstrapChat(page, {
    role: 'learner',
    messages: [{ id: 'init', role: 'user', content: '初始化', timestamp: Date.now() - 1_000 }]
  })
}

async function emitQuestions(page: Page, questions: unknown[]): Promise<void> {
  await page.evaluate((items) => {
    ;(window as any).__mockBus.emit('questions-v2', '', '补充信息', items)
  }, questions)
}

const UX_ARTIFACTS = 'tests/artifacts/questions-panel'

const SIX_QUESTIONS = [
  { id: 'tone', kind: 'text-options', title: '讲解语气', subtitle: '影响旁白与字幕的口吻', options: ['活泼', '沉稳'] },
  { id: 'palette', kind: 'svg-options', title: '色板', options: [
    { value: 'green', label: '深绿', svg: '<svg viewBox="0 0 80 56"><rect width="80" height="56" fill="#0F3D2E"/></svg>' },
    { value: 'cream', label: '奶油', svg: '<svg viewBox="0 0 80 56"><rect width="80" height="56" fill="#F5F1E8"/></svg>' }
  ] },
  { id: 'pace', kind: 'slider', title: '节奏', min: 1, max: 5, step: 1, default: 3 },
  { id: 'notes', kind: 'freeform', title: '还有什么要补充的', placeholder: '可以留空' },
  { id: 'topics', kind: 'multi-chip', title: '想覆盖的点', options: ['从众', '匿名', '情绪'] },
  { id: 'memo', kind: 'text-options', title: '是否把这条偏好写进你的档案', options: ['记下来', '不要记录'], allowAiDecision: false }
]

const workspaceState = (page: Page) => page.evaluate(() => {
  const state = (window as any).__workspaceStore.getState()
  return { open: state.open, tabs: state.tabs.length }
})
const sendChatCount = (page: Page) => page.evaluate(() =>
  (window as any).__mockCalls.filter((c: any) => c.method === 'sendChat').length)

test.describe('问卷页：整页填写、代选规则与版式', () => {
  test('全部题目一起摆在面板里；不逐题摆「交给 AI 判断」；必答题拦提交并滚到那道；未答题落成 AI 判断', async ({ page }) => {
    await setupChat(page)
    await emitQuestions(page, SIX_QUESTIONS)

    // 问卷自己把右侧面板打开，占一个标签页；输入框上方不再重复摆一张卡
    const form = page.getByTestId('questions-page')
    await expect(form).toBeVisible()
    expect(await workspaceState(page)).toEqual({ open: true, tabs: 1 })
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    // 六道题都在，不用翻页
    await expect(page.getByTestId('question-item')).toHaveCount(6)
    for (const title of ['讲解语气', '色板', '节奏', '还有什么要补充的', '想覆盖的点', '是否把这条偏好写进你的档案']) {
      await expect(form.getByText(title, { exact: true })).toHaveCount(1)
    }
    // 代选是页面顶上的一句话，不是每道题多出来的一个选项
    // （本 harness 没 mock getLocaleState，UI 走 en——断言用英文串，模型给的选项文本仍是中文）
    await expect(page.getByText('Let AI decide', { exact: true })).toHaveCount(0)
    await expect(form.getByText('You do not have to answer every question', { exact: false })).toBeVisible()
    await expect(form.getByText('Required', { exact: true })).toHaveCount(1)
    // 进度：滑块自带默认值，算答了一道
    await expect(page.getByTestId('questions-progress')).toHaveText('Answered 1 of 6')
    await page.screenshot({ path: `${UX_ARTIFACTS}/page-wide.png`, fullPage: true })

    // 单选：点了就选中、题号变成勾；再点一次取消（回到「交给 AI」）
    const lively = form.getByRole('button', { name: '活泼' })
    await lively.click()
    await expect(lively).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('questions-progress')).toHaveText('Answered 2 of 6')
    await lively.click()
    await expect(lively).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByTestId('questions-progress')).toHaveText('Answered 1 of 6')
    await lively.click()
    await form.getByTitle('深绿').click()
    await form.getByRole('button', { name: '从众' }).click()
    await page.screenshot({ path: `${UX_ARTIFACTS}/page-answered.png`, fullPage: true })

    // 必答题没答 → 拦下、不发任何消息，并滚到那道题
    await page.getByTestId('questions-submit').click()
    await expect(page.getByTestId('questions-required-notice')).toBeVisible()
    await expect(page.getByTestId('question-missing')).toHaveCount(1)
    await expect(page.getByTestId('question-missing')).toBeInViewport({ timeout: 3000 })
    await expect(page.getByTestId('question-missing')).toContainText('是否把这条偏好写进你的档案')
    expect(await sendChatCount(page)).toBe(0)
    await page.screenshot({ path: `${UX_ARTIFACTS}/page-required-blocked.png`, fullPage: true })

    // 答掉必答题 → 放行；答过的原样带上，其余没答的题统一落成「请 AI 根据已有信息判断」
    await form.getByRole('button', { name: '不要记录' }).click()
    await page.getByTestId('questions-submit').click()
    await expect.poll(() => sendChatCount(page)).toBeGreaterThan(0)
    const sent = await page.evaluate(() =>
      JSON.stringify((window as any).__mockCalls.find((c: any) => c.method === 'sendChat')))
    expect(sent).toContain('Let AI decide from the available information')
    expect(sent).toContain('不要记录')
    expect(sent).toContain('活泼')
    expect(sent).toContain('深绿')
    // 交卷后这一页收走；面板是为它开的、没有别的标签页，一并收起
    await expect(form).toHaveCount(0)
    await expect.poll(() => workspaceState(page)).toEqual({ open: false, tabs: 0 })
  })

  test('流式空档给骨架占位；题目到齐（换成定稿那一页）之后先前点的选项不丢', async ({ page }) => {
    await setupChat(page)
    await page.evaluate(() => (window as any).__mockBus.emit('questions-v2-delta', '', {
      id: 'q-stream', title: '《乌合之众》儿童讲解动画 · 几个关键问题', questions: []
    }))
    await expect(page.getByTestId('questions-skeleton')).toBeVisible()
    await expect(page.getByTestId('questions-streaming')).toBeVisible()
    await page.screenshot({ path: `${UX_ARTIFACTS}/page-streaming.png`, fullPage: true })

    // 题目一道道到：已经到的先答；到齐之前不能提交
    await page.evaluate(() => (window as any).__mockBus.emit('questions-v2-delta', '', {
      id: 'q-stream', title: '《乌合之众》儿童讲解动画 · 几个关键问题',
      questions: [{ id: 'tone', kind: 'multi-chip', title: '想覆盖的点', options: ['从众', '匿名'] }]
    }))
    const form = page.getByTestId('questions-page')
    await form.getByRole('button', { name: '从众' }).click()
    await expect(page.getByTestId('questions-submit')).toHaveCount(0)
    await page.evaluate(() => (window as any).__mockBus.emit('questions-v2', '', '《乌合之众》儿童讲解动画 · 几个关键问题', [
      { id: 'tone', kind: 'multi-chip', title: '想覆盖的点', options: ['从众', '匿名'] },
      { id: 'pace', kind: 'text-options', title: '节奏', options: ['快', '慢'] }
    ]))
    await expect(page.getByTestId('questions-streaming')).toHaveCount(0)
    await expect(page.getByTestId('questions-submit')).toBeVisible()
    await expect(page.getByTestId('questions-page')).toHaveCount(1)
    await expect(form.getByRole('button', { name: '从众' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('questions-progress')).toHaveText('Answered 1 of 2')
    expect(await workspaceState(page)).toEqual({ open: true, tabs: 1 })
  })

  test('把面板关了：输入框上方留一行入口；点开回到问卷，先前点的还在', async ({ page }) => {
    await setupChat(page)
    await emitQuestions(page, SIX_QUESTIONS)
    const form = page.getByTestId('questions-page')
    await form.getByRole('button', { name: '沉稳' }).click()

    await page.evaluate(() => (window as any).__workspaceStore.getState().setOpen(false))
    await expect(form).toHaveCount(0)
    const entry = page.locator('[data-testid="needs-you-card"][data-kind="questions"]')
    await expect(entry).toBeVisible()
    await expect(entry).toContainText('6 questions')
    await page.screenshot({ path: `${UX_ARTIFACTS}/entry-card.png`, fullPage: true })

    await page.getByTestId('questions-open').click()
    await expect(form).toBeVisible()
    await expect(entry).toHaveCount(0)
    await expect(form.getByRole('button', { name: '沉稳' })).toHaveAttribute('aria-pressed', 'true')
  })
})

test.describe('问卷页：挂靠宽度', () => {
  test.use({ viewport: { width: 400, height: 820 } })

  test('400 宽：面板不自己弹出来盖住对话，输入框上方有入口；点开占满整栏，不横向溢出；交卷后回到对话', async ({ page }) => {
    await setupChat(page)
    await emitQuestions(page, SIX_QUESTIONS)

    const entry = page.locator('[data-testid="needs-you-card"][data-kind="questions"]')
    await expect(entry).toBeVisible()
    await expect(page.getByTestId('questions-page')).toHaveCount(0)
    await expect(page.locator('textarea').last()).toBeVisible()
    await page.screenshot({ path: `${UX_ARTIFACTS}/docked-entry.png`, fullPage: true })

    await page.getByTestId('questions-open').click()
    const form = page.getByTestId('questions-page')
    await expect(form).toBeVisible()
    await expect(page.getByTestId('workspace-panel')).toHaveAttribute('data-fill', 'true')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    // 每个选项都完整地在窗口里（没有被右边裁掉）
    const clipped = await form.locator('.op-option, .op-option-tile').evaluateAll(nodes =>
      nodes.filter(node => { const r = node.getBoundingClientRect(); return r.left < 0 || r.right > window.innerWidth }).length)
    expect(clipped).toBe(0)
    await page.screenshot({ path: `${UX_ARTIFACTS}/docked-page.png`, fullPage: true })

    await form.getByRole('button', { name: '记下来' }).click()
    await page.getByTestId('questions-submit').click()
    await expect.poll(() => sendChatCount(page)).toBeGreaterThan(0)
    await expect(form).toHaveCount(0)
    await expect(page.locator('textarea').last()).toBeVisible()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
  })
})

test.describe('questions_v2 生命周期与动态附件', () => {
  test('模型 SVG 只保留静态图形，事件、脚本和外部资源不会进入主界面', async ({ page }) => {
    await setupChat(page)
    await page.evaluate(() => {
      ;(window as any).__svgExecuted = false
    })
    await emitQuestions(page, [
      {
        id: 'palette',
        kind: 'svg-options',
        title: '选择色板',
        options: [{
          value: 'green',
          label: '深绿',
          svg: '<svg viewBox="0 0 80 56" onload="window.__svgExecuted=true"><script>window.__svgExecuted=true</script><image href="https://attacker.invalid/pixel"/><rect width="80" height="56" fill="#0F3D2E"/></svg>'
        }]
      }
    ])

    await expect(page.getByTitle('深绿')).toBeVisible()
    await expect.poll(() => page.evaluate(() => (window as any).__svgExecuted)).toBe(false)
    const rendered = await page.getByTitle('深绿').locator('img').evaluate((img) =>
      decodeURIComponent(img.getAttribute('src')?.split(',', 2)[1] || '')
    )
    expect(rendered).toContain('<rect')
    expect(rendered).not.toMatch(/onload|script|image|https:/i)
  })

  test('只显示 Agent 对具体题目声明的附件位，不再有固定通用上传区', async ({ page }) => {
    await setupChat(page)
    await emitQuestions(page, [
      { id: 'work', kind: 'freeform', title: '学生作业', attach: true, attachHint: '请上传一张作业照片。' },
      { id: 'goal', kind: 'text-options', title: '反馈重点', options: ['鼓励', '纠错'] }
    ])

    await expect(page.getByTestId('question-attach-zone')).toHaveCount(1)
    await expect(page.getByTestId('question-attach-zone')).toContainText('请上传一张作业照片。')
    await expect(page.getByTestId('questions-file-input')).toHaveCount(1)
    await expect(page.getByTestId('questions-attachments')).toHaveCount(0)
    await expect(page.getByText('相关材料（选填）')).toHaveCount(0)
    await expect(page.getByTestId('legacy-question-unavailable')).toHaveCount(0)
  })

  test('没有 attach:true 时，问卷内不渲染或接管任何文件上传入口', async ({ page }) => {
    await setupChat(page)
    await emitQuestions(page, [
      { id: 'goal', kind: 'text-options', title: '反馈重点', options: ['鼓励', '纠错'] }
    ])

    await expect(page.getByTestId('question-attach-zone')).toHaveCount(0)
    await expect(page.getByTestId('questions-file-input')).toHaveCount(0)
    await expect(page.getByTestId('questions-attachments')).toHaveCount(0)
  })

  test('重载会话时用 pendingQuestion 把这份问卷带回面板里（标签页和面板都回来）', async ({ page }) => {
    await page.addInitScript({ content: MOCK_API })
    await page.goto('/')
    await page.waitForSelector('#root > *', { state: 'attached' })

    const restored = await page.evaluate(async () => {
      const conversation = {
        id: 'pending-conv',
        title: '待答问卷',
        role: 'learner',
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now(),
        messageCount: 1,
        config: {
          pendingQuestion: {
            artifactId: 'questions-pending',
            title: '恢复中的问卷',
            questions: [{ id: 'source', kind: 'freeform', title: '作业来源' }]
          }
        }
      }
      ;(window as any).__conversationList = [conversation]
      ;(window as any).__conversationMessages['pending-conv'] = [{
        id: 'tool-questions-pending',
        role: 'tool',
        toolName: 'questions_v2',
        questionsV2Version: 1,
        content: '恢复中的问卷',
        artifactRef: { id: 'questions-pending', type: 'questions', title: '恢复中的问卷', path: '' },
        timestamp: Date.now() - 1_000
      }]

      const chat = (window as any).__chatStore
      chat.setState({ conversations: [conversation] })
      await chat.getState().switchConversation('pending-conv')
      const artifacts = (window as any).__artifactStore.getState().artifacts
      const workspace = (window as any).__workspaceStore.getState()
      return {
        pending: chat.getState().pendingQuestionsV2?.artifactId,
        artifact: artifacts.some((artifact: any) => artifact.id === 'questions-pending'),
        tab: workspace.tabs.some((tab: any) => tab.artifactId === 'questions-pending'),
        open: workspace.open
      }
    })

    expect(restored).toEqual({ pending: 'questions-pending', artifact: true, tab: true, open: true })
    await expect(page.getByTestId('questions-page')).toBeVisible()
    await expect(page.getByRole('heading', { name: '恢复中的问卷' })).toBeVisible()
    await expect(page.getByTestId('questions-page').getByText('作业来源')).toBeVisible()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    await expect(page.getByTestId('legacy-question-unavailable')).toHaveCount(0)
  })
})
