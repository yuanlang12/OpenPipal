import { expect, test } from '@playwright/test'
import { emitMain, sentTexts, setupChat } from './chat-mock'

/**
 * 「需要你」—— AI 停下来等人的几种时刻（要你点头 / 选一个 / 填几项）都是输入框上方的同一张卡。
 * 一组题（questions_v2）那一种在 questions-v2-lifecycle.spec.ts。规范：docs/claude/design-system.md §5。
 *
 * 这里按用户看得见的结果验：卡出现在哪、对话流里还有没有重复的一份、输入框在不在、
 * 处理完留下什么记录、没等到回答就结束的请求会不会留一张按了没用的卡。
 * 事件都从 mock 的主进程通道进来（走真实的 store 处理路径），不直接往 store 里塞状态。
 */
const SHOTS = 'tests/artifacts/needs-you'

test.use({ viewport: { width: 1100, height: 760 } })

const setup = setupChat
const emit = emitMain

const permission = (requestId: string, command: string, reason = '执行命令') => ({
  requestId, tool: 'bash', args: { command }, risk: 'needs_confirmation', reason, conversationId: 'needs-conv'
})

test.describe('「需要你」：输入框上方的同一张卡', () => {
  test('选一个：卡在输入框上方，输入框还在；点选项就按它回答，卡收起；答过的提问不再留着能点的按钮', async ({ page }) => {
    await setup(page)
    await emit(page, 'ask-user', 'needs-conv', '通知用哪种口吻？', [{ label: '正式', value: 'formal' }, { label: '亲切', value: 'warm' }])

    const card = page.getByTestId('needs-you-card')
    await expect(card).toHaveAttribute('data-kind', 'choice')
    await expect(card.getByRole('heading', { name: '通知用哪种口吻？' })).toBeVisible()
    await expect(card.getByTestId('needs-you-option')).toHaveText(['正式', '亲切'])
    // 卡在输入框上面，输入框照常能用
    const cardBox = (await card.boundingBox())!
    const inputBox = (await page.locator('textarea').boundingBox())!
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(inputBox.y)
    await expect(page.locator('textarea')).toBeEditable()
    // 对话流里不再画一遍（以前选项按钮长在回答下面）
    await expect(page.getByTestId('chat-scroll').getByRole('button', { name: '正式' })).toHaveCount(0)
    await expect(page.getByTestId('chat-scroll').getByText('通知用哪种口吻？')).toHaveCount(0)
    await page.screenshot({ path: `${SHOTS}/choice.png` })

    await card.getByRole('button', { name: '亲切' }).click()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    expect((await sentTexts(page)).join('\n')).toContain('亲切')
    // 答过之后：选项按钮整个没了（以前一直留在历史里、再点会重发一次）；
    // 问的那句话回到对话里当一句普通的话——用户那句「亲切」才有头有尾
    await expect(page.getByRole('button', { name: '正式' })).toHaveCount(0)
    await expect(page.getByTestId('chat-scroll').getByText('通知用哪种口吻？')).toBeVisible()
  })

  test('不按选项答：直接在输入框里打字发出去也算回答，卡收起', async ({ page }) => {
    await setup(page)
    await emit(page, 'ask-user', 'needs-conv', '通知用哪种口吻？', [{ label: '正式', value: 'formal' }, { label: '亲切', value: 'warm' }])
    await expect(page.getByTestId('needs-you-card')).toBeVisible()
    await page.locator('textarea').fill('都不要，先给我看个大纲')
    await page.getByTestId('send-btn').click()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    expect((await sentTexts(page)).join('\n')).toContain('先给我看个大纲')
  })

  test('填几项：输入框不再被表单顶掉；必填没填不能提交；「都由你定」可以直接交', async ({ page }) => {
    await setup(page)
    await emit(page, 'ask-user', 'needs-conv', '补充几项信息', [], [
      { label: '年级', required: true, placeholder: '例如 五年级' },
      { label: '时间', type: 'select', options: ['周五下午', '周六上午'] },
      { label: '备注', type: 'textarea' }
    ])
    const card = page.getByTestId('needs-you-card')
    await expect(card).toHaveAttribute('data-kind', 'form')
    await expect(page.locator('textarea').last()).toBeVisible() // 聊天输入框还在（以前表单出现时它整个消失）
    await expect(page.getByTestId('send-btn')).toBeVisible()
    await expect(page.getByTestId('ask-user-submit')).toBeDisabled()
    await page.screenshot({ path: `${SHOTS}/form.png` })

    await card.getByLabel('年级').fill('五年级')
    await card.getByLabel('时间').selectOption('周六上午')
    await expect(page.getByTestId('ask-user-submit')).toBeEnabled()
    await page.getByTestId('ask-user-submit').click()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    const sent = (await sentTexts(page)).join('\n')
    expect(sent).toContain('年级: 五年级')
    expect(sent).toContain('时间: 周六上午')
  })

  test('填几项 ·「都由你定」：必填的没填也能交，已经填了的照样带上', async ({ page }) => {
    await setup(page)
    await emit(page, 'ask-user', 'needs-conv', '补充几项信息', [], [{ label: '年级', required: true }, { label: '主题' }])
    await page.getByTestId('needs-you-card').getByLabel('主题').fill('期中总结')
    await page.getByTestId('ask-user-you-decide').click()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    const sent = (await sentTexts(page)).join('\n')
    expect(sent).toContain('主题: 期中总结')
    expect(sent).toContain('都由你来定')
  })

  test('要你点头：卡上写清要做什么；状态行如实写「等你确认」而不是扫光的「处理中」；点了之后留一行记录', async ({ page }) => {
    await setup(page)
    await page.evaluate(() => (window as any).__chatStore.setState({ isStreaming: true }))
    await emit(page, 'permission-inline', permission('req-1', 'npm run build'))

    const card = page.getByTestId('needs-you-card')
    await expect(card).toHaveAttribute('data-kind', 'permission')
    await expect(card).toHaveAttribute('data-tone', 'warning')
    await expect(card.getByTestId('needs-you-detail')).toContainText('npm run build')
    await expect(page.getByTestId('needs-you-allow-session')).toBeVisible()
    // 对话流里没有第二张卡；这一轮的状态行写的是「等你确认」，没有还在跳的「正在…」
    await expect(page.getByTestId('chat-scroll').getByTestId('permission-card')).toHaveCount(0)
    const status = page.getByTestId('process-group-toggle').last()
    await expect(status).toHaveAttribute('data-awaiting-user', 'true')
    await expect(status).toHaveText('等你确认')
    await expect(status.locator('.sw-loading-shimmer')).toHaveCount(0)
    await expect(page.getByTestId('tool-live')).toHaveCount(0)
    await page.screenshot({ path: `${SHOTS}/permission.png` })

    await page.getByTestId('needs-you-allow').click()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    const calls = await page.evaluate(() => (window as any).__mockCalls.filter((c: any) => c.method === 'respondPermissionInline'))
    expect(calls).toHaveLength(1)
    expect(calls[0].args.slice(0, 2)).toEqual(['req-1', true])
    // 这一轮继续跑：状态行回到「处理中」；过程清单里留一行「已允许执行 · 执行命令 · npm run build」
    await expect(page.getByTestId('process-group-toggle').last()).not.toHaveAttribute('data-awaiting-user', 'true')
    const record = page.getByTestId('chat-scroll').getByTestId('permission-card')
    await expect(record).toHaveAttribute('data-status', 'approved')
    await expect(record).toContainText('已允许执行')
    await expect(record).toContainText('npm run build')
  })

  test('会删东西的请求：主操作是红的，不给「本次对话都允许」；拒绝之后记录里写「已拒绝」', async ({ page }) => {
    await setup(page)
    await page.evaluate(() => (window as any).__chatStore.setState({ isStreaming: true }))
    await emit(page, 'permission-inline', permission('req-del', 'rm -rf ./tmp/build-old', '删除文件：这条命令会删掉 ./tmp/build-old 下的全部内容'))
    await expect(page.getByTestId('needs-you-card').getByRole('heading')).toHaveText('需要确认：会删除文件')
    await expect(page.getByTestId('needs-you-allow-session')).toHaveCount(0)
    await expect(page.getByTestId('needs-you-allow')).toHaveClass(/op-btn-danger/)
    await page.screenshot({ path: `${SHOTS}/permission-delete.png` })
    await page.getByTestId('needs-you-deny').click()
    await expect(page.getByTestId('chat-scroll').getByTestId('permission-card')).toHaveAttribute('data-status', 'denied')
  })

  test('两件事同时在等：一次摆一件，右上角写着还有几件；处理完一件下一件接上', async ({ page }) => {
    await setup(page)
    await page.evaluate(() => (window as any).__chatStore.setState({ isStreaming: true }))
    await emit(page, 'permission-inline', permission('req-a', 'mkdir out'))
    await emit(page, 'permission-inline', permission('req-b', 'cp a.txt out/'))
    await expect(page.getByTestId('needs-you-card')).toHaveCount(1)
    await expect(page.getByTestId('needs-you-detail')).toContainText('mkdir out')
    await expect(page.getByTestId('needs-you-meta')).toHaveText('还有 1 件')
    await page.getByTestId('needs-you-allow').click()
    await expect(page.getByTestId('needs-you-detail')).toContainText('cp a.txt out/')
    await expect(page.getByTestId('needs-you-meta')).toHaveCount(0)
  })

  test('没等到回答就结束的请求不留卡：点了停止（这一轮结束）或主进程通知超时，卡撤下，记录里写「没有处理」', async ({ page }) => {
    await setup(page)
    await page.evaluate(() => (window as any).__chatStore.setState({ isStreaming: true }))
    await emit(page, 'permission-inline', permission('req-stop', 'npm publish'))
    await expect(page.getByTestId('needs-you-card')).toBeVisible()
    // 这一轮结束（用户点了停止）：名下不可能还有在等的请求
    await emit(page, 'stream-end', 'needs-conv')
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    await page.getByTestId('process-group-toggle').last().click()
    const record = page.getByTestId('chat-scroll').getByTestId('permission-card')
    await expect(record).toHaveAttribute('data-status', 'pending')
    await expect(record).toContainText('没有处理')
    await expect(record.getByRole('button')).toHaveCount(0)

    // 另一条路：轮次还在，但主进程说这条请求超时了
    await page.evaluate(() => (window as any).__chatStore.setState({ isStreaming: true }))
    await emit(page, 'permission-inline', permission('req-timeout', 'git push'))
    await expect(page.getByTestId('needs-you-detail')).toContainText('git push')
    await emit(page, 'permission-settled', { requestId: 'req-timeout', cause: 'timeout' })
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
  })

  test('记录里状态还是 pending 的旧请求（重启前没答完的）不会摆出来要人点', async ({ page }) => {
    await setup(page, [
      { id: 'u1', role: 'user', content: '清理一下', timestamp: Date.now() - 60_000 },
      { id: 'p-old', role: 'assistant', content: '请求执行操作：bash', messageKind: 'permission_request', permissionStatus: 'pending', timestamp: Date.now() - 50_000,
        permissionRequest: { requestId: 'req-old', tool: 'bash', args: { command: 'rm -rf ./cache' }, risk: 'needs_confirmation', reason: '删除文件' } },
      { id: 'a1', role: 'assistant', content: '先停在这里。', timestamp: Date.now() - 40_000 }
    ])
    await expect(page.getByText('先停在这里。')).toBeVisible()
    await expect(page.getByTestId('needs-you-card')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '允许', exact: true })).toHaveCount(0)
  })

  test('卡出现时原本贴着底在看的，还贴着底：最后一条回答不被卡挡住', async ({ page }) => {
    const now = Date.now()
    const history = Array.from({ length: 14 }).flatMap((_, i) => [
      { id: `u${i}`, role: 'user', content: `第 ${i + 1} 个问题`, timestamp: now - 100_000 + i * 2000 },
      { id: `a${i}`, role: 'assistant', content: `第 ${i + 1} 个回答。`.repeat(12), timestamp: now - 99_000 + i * 2000 }
    ])
    await setup(page, [...history, { id: 'last-user', role: 'user', content: '做个通知', timestamp: now - 2000 }, { id: 'last-answer', role: 'assistant', content: '最后一条回答：我先确认一件事。', timestamp: now - 1000 }])
    await page.getByTestId('chat-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
    await emit(page, 'ask-user', 'needs-conv', '通知用哪种口吻？', [{ label: '正式', value: 'formal' }, { label: '亲切', value: 'warm' }])
    const card = page.getByTestId('needs-you-card')
    await expect(card).toBeVisible()
    await expect.poll(async () => {
      const answer = await page.getByText('最后一条回答：我先确认一件事。').boundingBox()
      const cardBox = await card.boundingBox()
      return !!answer && !!cardBox && answer.y + answer.height <= cardBox.y
    }).toBe(true)
  })
})

test.describe('「需要你」：挂靠宽度', () => {
  test.use({ viewport: { width: 400, height: 820 } })

  test('400 宽下卡不横向溢出，按钮都在卡里', async ({ page }) => {
    await setup(page)
    await page.evaluate(() => (window as any).__chatStore.setState({ isStreaming: true }))
    await emit(page, 'permission-inline', permission('req-narrow', 'python3 scripts/export_grades.py --term 2026-autumn --out ./outputs/grades.xlsx'))
    const card = page.getByTestId('needs-you-card')
    await expect(card).toBeVisible()
    const box = (await card.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(400)
    for (const id of ['needs-you-allow-session', 'needs-you-deny', 'needs-you-allow']) {
      const button = (await page.getByTestId(id).boundingBox())!
      expect(button.x).toBeGreaterThanOrEqual(box.x)
      expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(400)
    await page.screenshot({ path: `${SHOTS}/permission-docked-400.png` })
  })
})

// 2026-12-08 主人实测：触发确认的 rm 在一条长命令的最后一行，卡片只露开头 120 个字——他看不到要删的是什么。
test.describe('「需要你」：长命令', () => {
  const longCommand = `cd /Users/x/workspace/ledger && python3 - <<'EOF'\n${Array.from({ length: 24 }, (_, i) => `line_${i} = re.sub(r"\\s+", " ", text_${i})`).join('\n')}\nEOF\nD=/tmp/demo-ledger.json; python3 ledger.py -f $D summary; rm -f $D`

  for (const width of [1100, 400]) {
    test(`${width} 宽：卡头写的是真原因和触发的那一句；整条命令都在卡里，滚得到最后一行，卡不被撑高`, async ({ page }) => {
      await page.setViewportSize({ width, height: 760 })
      await setup(page)
      await page.evaluate(() => (window as any).__chatStore.setState({ isStreaming: true }))
      await emit(page, 'permission-inline', permission('req-long', longCommand, '强制删除当前文件夹以外的文件（rm -f）: rm -f $D（D=/tmp/demo-ledger.json）'))
      const card = page.getByTestId('needs-you-card')
      await expect(card).toContainText('rm -f $D（D=/tmp/demo-ledger.json）')
      const detail = page.getByTestId('needs-you-detail')
      await expect(detail).toContainText('python3 ledger.py -f $D summary; rm -f $D')
      const size = await detail.evaluate(el => ({ shown: el.clientHeight, full: el.scrollHeight }))
      expect(size.shown).toBeLessThanOrEqual(140)
      expect(size.full).toBeGreaterThan(size.shown)
      await page.getByTestId('needs-you-allow').click({ trial: true })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.screenshot({ path: `${SHOTS}/permission-long-command-${width}.png` })
    })
  }
})
