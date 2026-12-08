/**
 * 目标（/goal）在对话里的那一行 —— 渲染端到 IPC 边界
 *
 * 目标以前是右边面板里的一个标签页（GoalTab）：一定目标面板就弹出来，窄窗里要自己点开才看得到进度。
 * 2026-11-21 起它在输入框上方有一行（components/GoalStrip.tsx，规则在 chat/goal.ts），不再进面板。
 *
 * 覆盖:
 *   T1 /goal <text> → setGoal IPC；主进程回推后那一行出现在输入框上方，右边面板不弹
 *   T2 检查没过、接着做 → 行尾写「已接着做 N 次」；点开看检查的人怎么说，点同一行收回去
 *   T3 达成 / T4 没达成先停了、检查出问题先停了
 *   T5 /goal clear、T7 行上的 × → clearGoal IPC；主进程回推 removed 后那一行消失
 *   T6 /goal show → showGoal IPC
 *   T8 普通消息不被 /goal 误伤
 *   T9 追完的目标摆到主人发下一句话为止
 *   T10 窄窗（贴在别的应用旁边）：那一行在对话里、输入框完整、不横向溢出
 *
 * Mock 策略:window.__mockBus + __mockCalls,不真启 Electron 主进程。真实链路（目标检查真的发生、接着做）
 * 由 scripts/diagnostics/ux-audit/run.mjs goal 在真 App 里验。
 */

import { test, expect, Page } from '@playwright/test'
import { bootstrapChat } from './helpers'

const ARTIFACTS_DIR = 'tests/artifacts/goal'

const MOCK = `
window.__mockBus = {
  listeners: {},
  on(event, fn) {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(fn);
    return () => { this.listeners[event] = this.listeners[event].filter(f => f !== fn); };
  },
  emit(event, ...args) {
    (this.listeners[event] || []).forEach(fn => fn(...args));
  }
};
window.__mockCalls = [];
const noop = () => {};
const noopSub = () => noop;
const mockConv = { id: 'goal-test-conv', title: 'goal 测试会话', role: 'learner', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 1 };
// App.tsx 的 ChatPanel 渲染条件是 messages.length > 0。塞一条初始消息让 ChatPanel 挂载,
// 否则 WelcomePage 渲染的 InputBar 不带 /goal 拦截。
const mockInitMessages = [{ id: 'msg-init', role: 'user', content: '初始化', timestamp: Date.now() - 60000 }];
window.api = {
  getLocaleState: async () => ({ preference: 'zh-CN', locale: 'zh-CN' }),
  // chat 基础(不会被 /goal 路径触发,但 InputBar 初始化要)
  sendChat: (messages, agentId, cfg, cid, wsid) => { window.__mockCalls.push({ method: 'sendChat', args: [messages, agentId, cfg, cid, wsid] }); },
  abortChat: noop,
  onStreamChunk: (cb) => window.__mockBus.on('stream-chunk', cb),
  onStreamEnd: (cb) => window.__mockBus.on('stream-end', cb),
  onTextFlush: (cb) => window.__mockBus.on('text-flush', cb),
  onToolStart: (cb) => window.__mockBus.on('tool-start', cb),
  onToolEnd: (cb) => window.__mockBus.on('tool-end', cb),
  onToolProgress: (cb) => window.__mockBus.on('tool-progress', cb),
  onAskUser: (cb) => window.__mockBus.on('ask-user', cb),
  onQuestionsV2: (cb) => window.__mockBus.on('questions-v2', cb),
  onThinking: (cb) => window.__mockBus.on('thinking', cb),
  onThinkingEnd: (cb) => window.__mockBus.on('thinking-end', cb),
  onArtifact: (cb) => window.__mockBus.on('artifact', cb),
  onArtifactDelta: (cb) => window.__mockBus.on('artifact-delta', cb),
  onVisualizer: (cb) => window.__mockBus.on('visualizer', cb),
  onVisualizerDelta: (cb) => window.__mockBus.on('visualizer-delta', cb),
  onMcpAppInline: (cb) => window.__mockBus.on('mcp-app-inline', cb),
  // 默认就是挂靠模式(sidebar 隐藏 → workspace 拿到全宽,模拟真实用户 420px 侧栏 UX)
  // 把回调存起来,goto 后再 emit 第一次 status
  onTargetStatus: (cb) => {
    setTimeout(() => cb({ connected: true, appName: '测试目标 app', isFullscreen: false }), 0);
    return window.__mockBus.on('target-status', cb);
  },
  onAppChanged: noopSub,
  onTitleUpdated: noopSub,
  onTaskExecuted: noopSub,
  onMemoryUpdated: noopSub,
  onPermissionRequest: noopSub,
  onPermissionRequestInline: noopSub,
  onDreamStatus: noopSub,
  pasteToTarget: async () => ({ success: true }),

  // 角色 / 会话
  getRoleInitState: async () => ({ hasRole: true, role: { name: 'learner', displayName: '学习助手', icon: '📖' } }),
  getAllRoles: async () => [{ name: 'learner', displayName: '学习助手', icon: '📖' }],
  getCurrentRole: async () => ({ name: 'learner', displayName: '学习助手', icon: '📖' }),
  switchRole: async (name) => ({ name, displayName: name, icon: '📖' }),
  listConversations: async () => [mockConv],
  createConversation: async (role) => ({ ...mockConv, role }),
  getConversation: async () => ({ ...mockConv, messages: mockInitMessages, config: {} }),
  getConversationMessages: async () => mockInitMessages,
  replaceMessages: async () => {},
  appendMessages: async () => {},
  deleteConversation: async () => {},
  updateConversationTitle: async () => {},

  // app / model
  getAppSettings: async () => ({ detected: [], disabled: [], browsers: [] }),
  setDisabledApps: async () => {},
  isCustomConfig: async () => ({ isCustom: false }),
  getModelConfig: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: 'gpt-4o' }),
  getModelConfigFull: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: 'gpt-4o' }),
  saveModelConfig: async () => {},
  testConnection: async () => ({ ok: true }),
  getProviders: async () => ({}),
  clearModelConfig: async () => {},
  getRealtimeConfig: async () => ({ url: '', model: '', hasKey: false }),
  startRealtime: async () => ({ success: false }),
  stopRealtime: noop,
  sendRealtimeEvent: noop,
  onRealtimeEvent: noopSub,
  onRealtimeState: noopSub,

  // ⭐ Goal 相关(P3 新加)
  setGoal: (cid, text) => { window.__mockCalls.push({ method: 'setGoal', args: [cid, text] }); },
  clearGoal: (cid) => { window.__mockCalls.push({ method: 'clearGoal', args: [cid] }); },
  showGoal: (cid) => { window.__mockCalls.push({ method: 'showGoal', args: [cid] }); },
  onArtifactUpdate: (cb) => window.__mockBus.on('artifact-update', cb),
};
`

async function setup(page: Page): Promise<void> {
  await page.addInitScript({ content: MOCK })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  // App 启动停在 WelcomePage(messages 为空)——bootstrapChat 建会话 + 塞一条初始消息把
  // WelcomePage 挤掉,让 ChatPanel 的 InputBar(带 /goal 拦截)挂载。
  await bootstrapChat(page, {
    role: 'learner',
    messages: [{ id: 'msg-init', role: 'user', content: '初始化', timestamp: Date.now() - 60000 }]
  })
  await page.waitForSelector('[data-testid="send-btn"]', { timeout: 10000 })
}

async function typeAndSend(page: Page, text: string): Promise<void> {
  const textarea = page.locator('textarea').first()
  await textarea.fill(text)
  // 用 send-btn 点击代替 Enter,避免 React state batching 在 Enter 时未刷的边界情况
  // (existing new-features.spec.ts 也是这个套路)
  await page.locator('[data-testid="send-btn"]').click()
  await page.waitForTimeout(200)
}

async function emitArtifactUpdate(
  page: Page,
  cid: string,
  artifact: { id: string; type: string; title: string; content: string; removed?: boolean }
): Promise<void> {
  await page.evaluate(
    ({ cid, artifact }) => window.__mockBus.emit('artifact-update', cid, artifact),
    { cid, artifact }
  )
  await page.waitForTimeout(150)
}

function buildGoal(opts: { text?: string; turnsUsed?: number; status?: string; reason?: string } = {}): any {
  return {
    text: opts.text ?? '修复登录 bug',
    maxTurns: 8,
    turnsUsed: opts.turnsUsed ?? 0,
    status: opts.status ?? 'active',
    consecutiveBlocks: 0,
    createdAt: Date.now(),
    lastCheck: opts.reason
      ? { ok: opts.status === 'done', reason: opts.reason, timestamp: Date.now() }
      : undefined
  }
}

test.use({ viewport: { width: 1200, height: 800 } })

const CID = 'goal-test-conv'
const pushGoal = (page: Page, goal: any): Promise<void> =>
  emitArtifactUpdate(page, CID, { id: `goal-${CID}`, type: 'goal', title: '🎯 目标', content: JSON.stringify(goal) })
const strip = (page: Page) => page.getByTestId('goal-strip')

test.describe('目标（/goal）在对话里的那一行', () => {
  test('T1 /goal <text> → setGoal IPC；那一行出现在输入框上方，右边面板不弹', async ({ page }) => {
    await setup(page)
    await typeAndSend(page, '/goal 修复登录 bug')

    const calls = await page.evaluate(() => window.__mockCalls)
    const setCall = calls.find((c: any) => c.method === 'setGoal')
    expect(setCall).toBeTruthy()
    expect(setCall.args[0]).toBe(CID)
    expect(setCall.args[1]).toBe('修复登录 bug')

    await pushGoal(page, buildGoal())
    await expect(strip(page)).toBeVisible({ timeout: 3000 })
    await expect(strip(page)).toHaveAttribute('data-status', 'set')
    await expect(page.getByTestId('goal-strip-text')).toHaveText('修复登录 bug')
    // 刚定、还没检查过：行尾什么都不写
    await expect(page.getByTestId('goal-strip-meta')).toHaveCount(0)
    // 在输入框上方；右边面板没有被顶出来
    const stripBox = (await strip(page).boundingBox())!
    const composerBox = (await page.locator('.op-composer').boundingBox())!
    expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(composerBox.y)
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)

    await page.screenshot({ path: `${ARTIFACTS_DIR}/t1-set-goal.png`, fullPage: true })
  })

  test('T2 检查没过、接着做 → 行尾写次数；点开看检查的人怎么说，点同一行收回去', async ({ page }) => {
    await setup(page)
    await pushGoal(page, buildGoal())
    await pushGoal(page, buildGoal({ turnsUsed: 2, reason: '测试还没跑通' }))
    await expect(strip(page)).toHaveAttribute('data-status', 'continuing')
    await expect(page.getByTestId('goal-strip-meta')).toHaveText('已接着做 2 次')
    // 收着：只有一行，检查的人说的话不摆出来
    await expect(page.getByTestId('goal-strip-detail')).toHaveCount(0)

    const toggle = page.getByTestId('goal-strip-toggle')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('goal-strip-detail')).toContainText('测试还没跑通')
    await page.screenshot({ path: `${ARTIFACTS_DIR}/t2-progress-open.png`, fullPage: true })
    await toggle.click()
    await expect(page.getByTestId('goal-strip-detail')).toHaveCount(0)
  })

  test('T3 达成 → 行尾写「已达成」', async ({ page }) => {
    await setup(page)
    await pushGoal(page, buildGoal({ turnsUsed: 2, status: 'done', reason: '已通过' }))
    await expect(strip(page)).toHaveAttribute('data-status', 'reached')
    await expect(page.getByTestId('goal-strip-meta')).toHaveText('已达成')
    await page.screenshot({ path: `${ARTIFACTS_DIR}/t3-done.png`, fullPage: true })
  })

  test('T4 没达成先停了；检查这一步出问题时不说「已达成」，也不把程序的报错当结论摆出来', async ({ page }) => {
    await setup(page)
    await pushGoal(page, buildGoal({ turnsUsed: 3, status: 'exceeded', reason: '还有两条用例没过' }))
    await expect(strip(page)).toHaveAttribute('data-status', 'stopped')
    await expect(page.getByTestId('goal-strip-meta')).toHaveText('没达成，先停了')
    await page.getByTestId('goal-strip-toggle').click()
    await expect(page.getByTestId('goal-strip-detail')).toContainText('还有两条用例没过')
    await expect(page.getByTestId('goal-strip-detail')).toContainText('接着做了 3 次')
    await page.screenshot({ path: `${ARTIFACTS_DIR}/t4-exceeded.png`, fullPage: true })

    const unchecked = buildGoal({ turnsUsed: 0, status: 'done', reason: 'checker error: 503' })
    unchecked.lastCheck.fallback = true
    await pushGoal(page, unchecked)
    await expect(strip(page)).toHaveAttribute('data-status', 'unchecked')
    await expect(page.getByTestId('goal-strip-meta')).toHaveText('没能检查，先停了')
    await expect(page.getByTestId('goal-strip-detail')).not.toContainText('checker error')
  })

  test('T5 /goal clear → clearGoal IPC；主进程回推 removed 后那一行消失', async ({ page }) => {
    await setup(page)
    await typeAndSend(page, '/goal clear')
    const calls = await page.evaluate(() => window.__mockCalls)
    const clearCall = calls.find((c: any) => c.method === 'clearGoal')
    expect(clearCall).toBeTruthy()
    expect(clearCall.args[0]).toBe(CID)

    await pushGoal(page, buildGoal())
    await expect(strip(page)).toBeVisible({ timeout: 3000 })
    await emitArtifactUpdate(page, CID, { id: `goal-${CID}`, type: 'goal', title: '', content: '', removed: true })
    await expect(strip(page)).toHaveCount(0)
  })

  test('T6 /goal show → showGoal IPC', async ({ page }) => {
    await setup(page)
    await typeAndSend(page, '/goal show')

    const calls = await page.evaluate(() => window.__mockCalls)
    const showCall = calls.find((c: any) => c.method === 'showGoal')
    expect(showCall).toBeTruthy()
    expect(showCall.args[0]).toBe(CID)

    // /goal 单独(无参数)也走 show
    await typeAndSend(page, '/goal')
    const calls2 = await page.evaluate(() => window.__mockCalls)
    const showCalls = calls2.filter((c: any) => c.method === 'showGoal')
    expect(showCalls.length).toBeGreaterThanOrEqual(2)
  })

  test('T7 行上的 × → clearGoal IPC', async ({ page }) => {
    await setup(page)
    await pushGoal(page, buildGoal())
    await expect(page.getByTestId('goal-strip-clear')).toBeVisible({ timeout: 3000 })
    await page.evaluate(() => { window.__mockCalls = [] })

    await page.getByTestId('goal-strip-clear').click()
    await page.waitForTimeout(150)

    const calls = await page.evaluate(() => window.__mockCalls)
    const clearCall = calls.find((c: any) => c.method === 'clearGoal')
    expect(clearCall).toBeTruthy()
    expect(clearCall.args[0]).toBe(CID)
  })

  test('T8 sendChat 路径不被 /goal 误伤(普通消息正常发送)', async ({ page }) => {
    await setup(page)
    await typeAndSend(page, '你好')

    const calls = await page.evaluate(() => window.__mockCalls)
    const sendCall = calls.find((c: any) => c.method === 'sendChat')
    expect(sendCall).toBeTruthy()

    const goalCalls = calls.filter((c: any) =>
      ['setGoal', 'clearGoal', 'showGoal'].includes(c.method)
    )
    expect(goalCalls.length).toBe(0)
  })

  test('T9 追完的目标摆到主人发下一句话为止；还在追的不受影响', async ({ page }) => {
    await setup(page)
    // 还在追：发了消息那一行也在
    await pushGoal(page, buildGoal({ turnsUsed: 1, reason: '还差一步' }))
    await typeAndSend(page, '继续')
    await page.evaluate(() => window.__mockBus.emit('stream-end', 'goal-test-conv'))
    await expect(strip(page)).toBeVisible()

    // 达成了：结果先摆着
    await pushGoal(page, { ...buildGoal({ turnsUsed: 1, status: 'done', reason: '已通过' }), endedAt: Date.now() })
    await expect(strip(page)).toHaveAttribute('data-status', 'reached')
    // 主人说了下一句：让位
    await page.waitForTimeout(20)
    await typeAndSend(page, '谢谢')
    await expect(strip(page)).toHaveCount(0)
  })
})

test.describe('目标那一行：窄窗（贴在别的应用旁边）', () => {
  test.use({ viewport: { width: 420, height: 700 } })

  test('T10 那一行在对话里、输入框完整、不横向溢出；右边面板不弹', async ({ page }) => {
    await setup(page)
    await typeAndSend(page, '/goal 把这学期三次月考的成绩整理成一份分析报告，再做一个能发家长群的网页版')
    await pushGoal(page, buildGoal({ text: '把这学期三次月考的成绩整理成一份分析报告，再做一个能发家长群的网页版', turnsUsed: 2, reason: '网页版还没做' }))
    await expect(strip(page)).toBeVisible({ timeout: 3000 })
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
    expect((await page.locator('.op-composer').boundingBox())!.width).toBeGreaterThan(300)
    const box = (await strip(page).boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(420)
    expect(box.height).toBeLessThan(48) // 收着就是一行：长目标截断，不折成好几行
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    // 行尾的次数和清除按钮没被长目标挤掉
    await expect(page.getByTestId('goal-strip-meta')).toBeVisible()
    await expect(page.getByTestId('goal-strip-clear')).toBeVisible()
    await page.screenshot({ path: `${ARTIFACTS_DIR}/t10-narrow.png`, fullPage: true })

    // 点开：长目标在原地完整显示
    await page.getByTestId('goal-strip-toggle').click()
    await expect(page.getByTestId('goal-strip-detail')).toContainText('网页版还没做')
    expect((await strip(page).boundingBox())!.height).toBeGreaterThan(60)
    await page.screenshot({ path: `${ARTIFACTS_DIR}/t10-narrow-open.png`, fullPage: true })
  })
})
