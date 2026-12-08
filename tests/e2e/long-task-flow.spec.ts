import { expect, test, type Page } from '@playwright/test'
import { emitMain, setupChat } from './chat-mock'

/**
 * 长任务里对话给人看什么：执行中 / 做完后是两个场景，都不该是全部细节。
 * 所有者 2026-11-18：「随着 AI 越来越擅长做长程任务，可能要给用户看的更不应该是全面的细节了。」
 * 规范：docs/claude/design-system.md §5；现算规则 chat/turnProgress.ts（单测 turn-progress.test.ts）。
 *
 * 这里按看得见的结果验：
 *   执行中 —— 计划（AI 自己列的那几步）+ 最近几步，前面的收成一行；步数翻倍，摆出来的行数不变；
 *            更新计划的调用不占行、不把右边的面板顶出来。
 *   做完后 —— 一行「处理完成」；点开先是一句统计，清单太长先摆一截；计划没做完就留在台面上。
 *            成果（预览 + 文件）都在回答下面那一张卡里。
 *   窄窗   —— 旁边的面板不自动弹出、不把对话挤没。
 */
const SHOTS = 'tests/artifacts/long-task'
test.use({ viewport: { width: 1100, height: 800 } })

const T0 = Date.now() - 120_000
let seq = 0
const at = (): number => T0 + (seq += 1) * 500
const tool = (toolName: string, extra: Record<string, unknown> = {}) => ({ id: `t${seq + 1}`, role: 'tool', messageKind: 'tool', toolName, content: `${toolName} 完成`, timestamp: at(), ...extra })
const say = (content: string) => ({ id: `a${seq + 1}`, role: 'assistant', messageKind: 'assistant', content, timestamp: at() })
const plan = (done: number, total = 5) => tool('update_todos', {
  content: `任务清单已更新（${done}/${total} 完成）`,
  toolArgs: JSON.stringify({ todos: Array.from({ length: total }, (_, i) => ({ content: `计划第 ${i + 1} 步`, status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending' })) })
})
const write = (path: string) => tool('write', { toolArgs: JSON.stringify({ path }), content: 'Successfully wrote 120 bytes' })
const edit = (path: string) => tool('edit', { toolArgs: JSON.stringify({ path }), content: 'Successfully replaced text' })
const bash = (command: string, ok = true) => tool('bash', { toolArgs: JSON.stringify({ command }), content: ok ? 'done\n[exit code: 0]' : 'boom\n[exit code: 1]' })

/** 一件三十来步的活：列计划、读文件、跑命令、反复改文件、中间交代几句 */
function longTurn(planDone: number): unknown[] {
  seq = 0
  return [
    { id: 'u1', role: 'user', content: '把三次月考成绩整理成一份分析报告', timestamp: T0 },
    plan(0),
    tool('ls', { content: 'scores/\nREADME.md' }), tool('read'), tool('read'), tool('read'), tool('grep', { content: 'a.csv:2: 张一诺' }),
    plan(1),
    say('数据读完了，接着算平均分。'),
    bash('wc -l scores/*.csv'), bash('sort scores/11.csv'), bash('ls no-such-folder', false),
    write('/work/analysis/summary.md'), edit('/work/analysis/summary.md'), edit('/work/analysis/summary.md'),
    tool('read'),
    plan(2),
    say('分析有了，开始写报告正文。'),
    write('/work/report/成绩分析报告.md'), edit('/work/report/成绩分析报告.md'), edit('/work/report/成绩分析报告.md'),
    tool('find', { content: 'a.md\nb.md' }), tool('read'),
    plan(planDone)
  ]
}

const setTurn = (page: Page, messages: unknown[], streaming: boolean): Promise<void> =>
  page.evaluate(([list, live]) => { (window as any).__chatStore.setState({ messages: list, isStreaming: live }) }, [messages, streaming] as const)

const stepRows = (page: Page) => page.getByTestId('process-steps').last().locator(':scope > *')

test.describe('执行中：摆出来的东西不随任务变长而变多', () => {
  test('计划钉在输入框上方（收着一行、点开整份），最近几步在过程里，前面的收成一行；更新计划的调用不占行', async ({ page }) => {
    await setupChat(page)
    await setTurn(page, longTurn(3), true)

    // 计划：AI 自己列的那几步，做到第几步——在输入框上方，不在对话流里（任务一长会被滚走）
    const strip = page.getByTestId('plan-strip')
    await expect(strip).toHaveAttribute('data-done', '3')
    await expect(strip).toHaveAttribute('data-total', '5')
    await expect(page.getByTestId('plan-strip-text')).toHaveText('计划第 4 步')
    await expect(page.getByTestId('plan-strip-meta')).toHaveText('3/5')
    await expect(page.getByTestId('chat-scroll').getByTestId('process-plan')).toHaveCount(0)
    // 默认收着；点开是整份清单，再点收回
    await expect(page.getByTestId('plan-strip-list')).toHaveCount(0)
    await page.getByTestId('plan-strip-toggle').click()
    await expect(page.getByTestId('plan-strip-list').getByTestId('process-plan-item')).toHaveCount(5)
    await expect(page.getByTestId('plan-strip-list').locator('[data-status="in_progress"]')).toHaveText('计划第 4 步')
    await page.getByTestId('plan-strip-toggle').click()
    await expect(page.getByTestId('plan-strip-list')).toHaveCount(0)
    // 更新计划的那几次调用不摆成一行行的「更新任务清单」
    await expect(page.getByTestId('chat-scroll').getByText('更新任务清单')).toHaveCount(0)

    // 前面的收成一行，带一句「做了些什么」；最近 4 行摆着
    const earlier = page.getByTestId('process-earlier')
    await expect(earlier).toContainText('前面')
    await expect(earlier).toContainText('执行命令 3 条（1 条没成功）')
    await expect(earlier).toContainText('写改')
    await expect(stepRows(page)).toHaveCount(5) // 前面那一行 + 最近 4 行（计划在输入框上方）
    await page.screenshot({ path: `${SHOTS}/during.png` })

    // 想看就点开：前面那一截逐行展开
    await earlier.getByRole('button').first().click()
    await expect(earlier.getByText('数据读完了，接着算平均分。')).toBeVisible()
  })

  test('步数翻倍，摆出来的行数和高度不变', async ({ page }) => {
    await setupChat(page)
    const base = longTurn(3)
    await setTurn(page, base, true)
    await expect(stepRows(page)).toHaveCount(5)
    const before = await page.getByTestId('process-group').last().evaluate(el => Math.round(el.getBoundingClientRect().height))

    // 再多做四十步（读、跑命令、改另一个文件交替）
    const more = Array.from({ length: 40 }, (_, i) => i % 3 === 0 ? tool('read') : i % 3 === 1 ? bash(`step ${i}`) : edit(`/work/extra-${i}.md`))
    await setTurn(page, [...base, ...more], true)
    await expect(page.getByTestId('process-earlier')).toBeVisible()
    await expect(stepRows(page)).toHaveCount(5)
    const after = await page.getByTestId('process-group').last().evaluate(el => Math.round(el.getBoundingClientRect().height))
    expect(Math.abs(after - before)).toBeLessThanOrEqual(40)
    expect(after).toBeLessThan(480)
  })

  test('AI 更新计划时不把右边的面板顶出来（计划在输入框上方）', async ({ page }) => {
    await setupChat(page)
    await setTurn(page, longTurn(1), true)
    await emitMain(page, 'artifact', 'needs-conv', {
      id: 'todos-needs-conv', type: 'todos', title: '任务清单',
      content: JSON.stringify({ todos: [{ content: '计划第 1 步', status: 'completed' }, { content: '计划第 2 步', status: 'in_progress' }] })
    })
    await page.waitForTimeout(300)
    const workspace = await page.evaluate(() => { const s = (window as any).__workspaceStore.getState(); return { open: s.open, tabs: s.tabs.length } })
    expect(workspace).toEqual({ open: false, tabs: 0 })
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
  })
})

test.describe('做完后：一行收口，点开才有过程', () => {
  const finished = (planDone: number): unknown[] => [...longTurn(planDone), say('三次月考的成绩整理好了：语文和英语稳步上升，数学需要关注。')]

  test('台面上只有一行「处理完成」和汇报；点开先是一句统计，清单太长先摆一截', async ({ page }) => {
    await setupChat(page)
    await setTurn(page, finished(5), false)
    await expect(page.getByText('三次月考的成绩整理好了')).toBeVisible()
    await expect(page.getByTestId('process-steps')).toHaveCount(0) // 过程收着
    await expect(page.getByTestId('process-plan-unfinished')).toHaveCount(0) // 计划做完了，不占台面
    await expect(page.getByTestId('plan-strip')).toHaveCount(0) // 做完了，输入框上方那一行也走了
    await page.screenshot({ path: `${SHOTS}/done-collapsed.png` })

    await page.getByTestId('process-group-toggle').last().click()
    const digest = page.getByTestId('process-digest')
    await expect(digest).toContainText('做了 17 步') // 5 次翻文件 + 3 条命令 + 6 次写改 + 1 次读 + 2 次查找读取；更新计划的 4 次不算
    await expect(digest).toContainText('执行命令 3 条（1 条没成功）')
    await expect(digest).toContainText('写改 2 个文件')
    await expect(digest).toContainText('计划 5 项全部完成')
    // 计划回到这一轮的过程里：点开能翻到当时列的那几步
    await expect(page.getByTestId('process-steps').getByTestId('process-plan')).toHaveAttribute('data-total', '5')
    await page.screenshot({ path: `${SHOTS}/done-expanded.png` })
  })

  test('点开是全部过程，不限行数；点开的地方就能收回去，收起后只剩用时那一行', async ({ page }) => {
    await setupChat(page)
    const long = [...longTurn(5), ...Array.from({ length: 12 }, (_, i) => [say(`第 ${i + 1} 份写好了。`), write(`/work/out/part-${i + 1}.md`)]).flat(), say('全部做完了。')]
    await setTurn(page, long, false)
    const toggle = page.getByTestId('process-group-toggle').last()
    await toggle.click()
    await expect(page.getByText('第 12 份写好了。')).toBeVisible() // 最后一行也在，没有被截掉
    expect(await stepRows(page).count()).toBeGreaterThan(24)
    // 展开着：标题行上的箭头常显（它就是「收起」）
    await page.mouse.move(5, 5)
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect.poll(() => toggle.locator('svg').evaluate(el => getComputedStyle(el).opacity)).toBe('1')
    await toggle.click()
    await expect(page.getByTestId('process-steps')).toHaveCount(0)
    await expect(toggle).toContainText('处理完成')
  })

  test('没做完就停了：计划留在台面上，看得到停在哪一步', async ({ page }) => {
    await setupChat(page)
    await setTurn(page, longTurn(2), false) // 做到第 3 步时停了，没有汇报
    const unfinished = page.getByTestId('process-plan-unfinished')
    await expect(unfinished).toBeVisible()
    await expect(unfinished.getByTestId('process-plan')).toHaveAttribute('data-done', '2')
    await expect(unfinished.locator('[data-status="in_progress"]')).toHaveText('计划第 3 步')
    await page.screenshot({ path: `${SHOTS}/stopped-midway.png` })
  })

  test('一件长任务做完不提示「对话较长」（以前按消息条数算，过程里每一步都算一条）；上下文真的快满了才提', async ({ page }) => {
    await setupChat(page)
    const many = [...longTurn(5), ...Array.from({ length: 30 }, () => tool('read')), say('做完了。')]
    await setTurn(page, many, false)
    await expect(page.getByText('做完了。')).toBeVisible()
    await expect(page.getByTestId('long-conversation-hint')).toHaveCount(0)
    await page.evaluate(() => {
      const store = (window as any).__chatStore
      const id = store.getState().activeConversationId
      store.setState({ contextUsage: { [id]: { promptTokens: 170_000, contextWindow: 200_000, budget: 200_000, compacted: false } } })
    })
    await expect(page.getByTestId('long-conversation-hint')).toBeVisible()
  })
})

test.describe('成果：预览和文件在同一张卡里', () => {
  const preview = { id: 'doc-1', type: 'markdown', title: '成绩分析报告', content: '# 成绩分析报告' }
  const anchor = () => tool('create_artifact', { content: '已创建预览: 成绩分析报告', artifactRef: { id: 'doc-1', type: 'markdown', title: '成绩分析报告', path: '/tmp/doc-1' } })
  const withPreview = (streaming: boolean): unknown[] => {
    seq = 0
    const base = [{ id: 'u1', role: 'user', content: '写一份成绩分析报告', timestamp: T0 }, tool('read'), anchor(), write('/work/web/成绩说明.html')]
    return streaming ? base : [...base, say('报告和网页都做好了。')]
  }
  const seedArtifact = (page: Page) => page.evaluate((artifact) => {
    (window as any).__artifactStore.getState().addArtifact({ ...artifact, messageId: '', createdAt: Date.now(), rehydrated: true })
  }, preview)

  test('做完后：预览进回答下面的成果卡，和文件同一个样，不在原地再摆一遍；点了在工作区打开', async ({ page }) => {
    await setupChat(page)
    await seedArtifact(page)
    await setTurn(page, withPreview(false), false)
    const card = page.getByTestId('turn-outputs-card')
    await expect(card.getByTestId('turn-output-preview')).toContainText('成绩分析报告')
    await expect(card.getByTestId('turn-output-deliverable')).toContainText('成绩说明.html')
    await expect(page.getByTestId('artifact-output')).toHaveCount(0)
    await expect(page.getByText('在工作空间打开')).toHaveCount(0)
    // 成果卡排在汇报后面
    const reportBox = (await page.getByText('报告和网页都做好了。').boundingBox())!
    const cardBox = (await card.boundingBox())!
    expect(cardBox.y).toBeGreaterThan(reportBox.y)
    await page.screenshot({ path: `${SHOTS}/outputs-card.png` })

    await card.getByRole('button', { name: /成绩分析报告/ }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__workspaceStore.getState().tabs.some((tab: any) => tab.artifactId === 'doc-1'))).toBe(true)
  })

  test('成果里的视频点「打开」：在右边的内置浏览器里放，不交给系统播放器', async ({ page }) => {
    await setupChat(page)
    await page.evaluate(() => {
      (window as any).__openedBySystem = []
      ;(window as any).api.openFile = (path: string) => { (window as any).__openedBySystem.push(path) }
    })
    seq = 0
    await setTurn(page, [{ id: 'u1', role: 'user', content: '做个 25 秒的竖屏短片', timestamp: T0 }, write('/work/video/猫爪 25s.mp4'), say('短片导出好了。')], false)
    const row = page.getByTestId('turn-outputs-card').getByTestId('turn-output-deliverable')
    await expect(row).toHaveAttribute('data-kind', 'video')
    await row.getByRole('button', { name: /猫爪/ }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__workspaceStore.getState().tabs.map((tab: any) => `${tab.kind} ${tab.url || tab.filePath}`)))
      .toEqual(['preview file:///work/video/%E7%8C%AB%E7%88%AA%2025s.mp4'])
    expect(await page.evaluate(() => (window as any).__openedBySystem)).toEqual([])
  })

  test('执行中：预览一做出来就摆在原地，能马上点开看', async ({ page }) => {
    await setupChat(page)
    await seedArtifact(page)
    await setTurn(page, withPreview(true), true)
    await expect(page.getByTestId('artifact-output')).toContainText('成绩分析报告')
    await expect(page.getByTestId('turn-outputs-card')).toHaveCount(0)
  })

  // 动画是「一页 + 它用到的场景文件」：场景是那一页的零件，对话里只摆那一页（所有者 2026-11-27）
  const scene = { id: 'artifact-scene1', type: 'code', language: 'jsx', title: '片头场景.jsx', content: 'function Scene(){ return null }' }
  const film = { id: 'film-1', type: 'html', title: '片头动画', content: '<x-dc><x-import component-from-global-scope="Scene" from="./animations.jsx ./artifact-scene1.jsx"></x-import></x-dc>' }
  const anchorOf = (artifact: { id: string; type: string; title: string }) =>
    tool('create_artifact', { content: `已创建预览: ${artifact.title}`, artifactRef: { id: artifact.id, type: artifact.type, title: artifact.title, path: `/tmp/${artifact.id}` } })
  const add = (page: Page, artifact: unknown) => page.evaluate((item) => {
    (window as any).__artifactStore.getState().addArtifact({ ...(item as object), messageId: '', createdAt: Date.now(), rehydrated: true })
  }, artifact)

  test('做完后：成果卡只摆那一页，它用到的场景文件不单独算一件', async ({ page }) => {
    await setupChat(page)
    await add(page, scene)
    await add(page, film)
    seq = 0
    await setTurn(page, [{ id: 'u1', role: 'user', content: '做个片头', timestamp: T0 }, anchorOf(scene), anchorOf(film), say('片头做好了。')], false)
    const rows = page.getByTestId('turn-outputs-card').getByTestId('turn-output-preview')
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('片头动画')
    await expect(page.getByTestId('turn-outputs-card')).not.toContainText('片头场景')
    await page.screenshot({ path: `${SHOTS}/outputs-card-film-only.png` })
  })

  test('执行中：场景文件写出来时不冒成果行（那一页还没到也一样），那一页到了只摆它一行', async ({ page }) => {
    await setupChat(page)
    await add(page, scene)
    seq = 0
    const head = [{ id: 'u1', role: 'user', content: '做个片头', timestamp: T0 }, anchorOf(scene)]
    await setTurn(page, head, true)
    await expect(page.getByText('片头场景').first()).toBeVisible()
    await expect(page.getByTestId('artifact-output')).toHaveCount(0)

    await add(page, film)
    await setTurn(page, [...head, anchorOf(film)], true)
    await expect(page.getByTestId('artifact-output')).toHaveCount(1)
    await expect(page.getByTestId('artifact-output')).toContainText('片头动画')
    await page.screenshot({ path: `${SHOTS}/outputs-running-film-only.png` })
  })

  test('没被哪一页用到的 jsx 是成品：做完后照样在成果卡里', async ({ page }) => {
    await setupChat(page)
    await add(page, scene)
    seq = 0
    await setTurn(page, [{ id: 'u1', role: 'user', content: '写个组件', timestamp: T0 }, anchorOf(scene), say('组件写好了。')], false)
    await expect(page.getByTestId('turn-outputs-card').getByTestId('turn-output-preview')).toContainText('片头场景')
  })
})

test.describe('窄窗（贴在别的应用旁边，400 宽）：只摆一栏', () => {
  test.use({ viewport: { width: 400, height: 820 } })
  const htmlArtifact = { id: 'page-1', type: 'html', title: '成绩说明', content: '<h1>成绩说明</h1>' }

  test('AI 出了成品不自动把面板弹出来盖住对话；自己点开时面板占满整栏，关掉回到对话', async ({ page }) => {
    await setupChat(page)
    await emitMain(page, 'artifact', 'needs-conv', htmlArtifact)
    await page.waitForTimeout(400)
    // 登记成了标签页，但面板没开；输入框还是完整的宽度（以前被挤成一条缝）
    const state = await page.evaluate(() => { const s = (window as any).__workspaceStore.getState(); return { open: s.open, tabs: s.tabs.length, narrow: s.narrow } })
    expect(state).toEqual({ open: false, tabs: 1, narrow: true })
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
    const composer = (await page.locator('.op-composer').boundingBox())!
    expect(composer.width).toBeGreaterThan(300)

    // 用户自己点开：面板占满整栏，对话那一栏让位（不是两边各挤一半）
    await page.evaluate(() => (window as any).__workspaceStore.getState().setOpen(true))
    const panel = page.getByTestId('workspace-panel')
    await expect(panel).toHaveAttribute('data-fill', 'true')
    expect((await panel.boundingBox())!.width).toBeGreaterThan(300)
    await expect(page.locator('.op-composer')).toBeHidden()
    await page.screenshot({ path: `${SHOTS}/narrow-panel-open.png` })

    await page.evaluate(() => (window as any).__workspaceStore.getState().setOpen(false))
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
    await expect(page.locator('.op-composer')).toBeVisible()
  })

  test('回到宽窗口：窄窗里没弹出来的成品自己打开；从宽变窄时开着的面板先收起，变宽再回来', async ({ page }) => {
    await setupChat(page)
    await emitMain(page, 'artifact', 'needs-conv', htmlArtifact)
    await page.waitForTimeout(300)
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
    await page.setViewportSize({ width: 1200, height: 820 })
    await expect(page.getByTestId('workspace-panel')).toBeVisible()
    await expect(page.getByTestId('workspace-panel')).not.toHaveAttribute('data-fill', 'true')
    await expect(page.locator('.op-composer')).toBeVisible()

    await page.setViewportSize({ width: 400, height: 820 })
    await expect(page.getByTestId('workspace-panel')).toHaveCount(0)
    await expect(page.locator('.op-composer')).toBeVisible()
    await page.setViewportSize({ width: 1200, height: 820 })
    await expect(page.getByTestId('workspace-panel')).toBeVisible()
  })
})
