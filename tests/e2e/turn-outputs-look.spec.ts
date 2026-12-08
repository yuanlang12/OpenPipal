import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'

/**
 * 对话里「执行中看细节、做完看汇报和成果」的观感截图（真 Electron；不调模型、不花钱，但要起真窗口，默认不跑）。
 *   OPENPIPAL_OUTPUTS_LOOK=1 npx playwright test turn-outputs-look
 * 产物在 tests/artifacts/turn-outputs-look/*.png。消息是塞进去的，文件是真写进团队共享文件夹的，
 * 交接进度走真的 chat:tool-progress 事件——截到的是成果卡 / 交接进度行的真实渲染。
 */
const ON = !!process.env.OPENPIPAL_OUTPUTS_LOOK
const ARTIFACTS = 'tests/artifacts/turn-outputs-look'
// 改之前先拍一轮对照：OUTPUTS_LOOK_PREFIX=before-（只作用在 08 之后的卡片 / 目录栏截图上）
const SHOT = process.env.OUTPUTS_LOOK_PREFIX || ''

interface Stores {
  __chatStore: { setState(s: unknown): void; getState(): { activeConversationId: string | null; newConversation(role: string): Promise<void>; newConversationInTeam(teamId: string, channel?: string, title?: string): Promise<void> } }
  __appStore: { getState(): { setTheme(theme: string): void } }
  api: { foundTeam(): Promise<{ id: string }> }
}

const tool = (id: string, toolName: string, timestamp: number, content: string, toolArgs: unknown = {}): Record<string, unknown> =>
  ({ id, role: 'tool', toolName, toolArgs: JSON.stringify(toolArgs), content, timestamp })

async function setMessages(page: Page, messages: unknown[], streaming = false): Promise<void> {
  await page.evaluate(({ messages, streaming }) => {
    (window as unknown as Stores).__chatStore.setState({ messages, isStreaming: streaming })
  }, { messages, streaming })
}

test.describe('对话内容观感截图：过程 / 汇报 / 成果', () => {
  test.skip(!ON, '要起真窗口，默认不跑。OPENPIPAL_OUTPUTS_LOOK=1 npx playwright test turn-outputs-look')
  test.setTimeout(4 * 60 * 1000)

  test('团队话题（两轮）、执行中的交接、普通对话、暗色、窄窗', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const { app, home, dispose } = await launchIsolatedElectron({
      config: { modelConfig: { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-look', apiFormat: 'openai', model: 'look-model' } },
      env: { OPENPIPAL_HTTP_PORT: '3143' }
    })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })

      // ── 团队 + 共享文件夹里的真文件 ──
      const teamId = await page.evaluate(async () => (await (window as unknown as Stores).api.foundTeam()).id)
      const shared = join(home, '.openpipal', 'teams', teamId, 'shared')
      const now = Date.now()
      const T1 = now - 20 * 60_000
      const T2 = now - 5 * 60_000
      const put = (rel: string, body: string, at: number): void => {
        const file = join(shared, rel)
        mkdirSync(join(file, '..'), { recursive: true })
        writeFileSync(file, body)
        utimesSync(file, at / 1000, at / 1000)
      }
      const first = T1 + 6 * 60_000
      put('ACCEPTANCE.md', '# 完成标准\n1. 能离线打开\n', first)
      put('deliverable/index.html', '<!doctype html><html><head><title>梵高的小镇</title></head><body></body></html>', first)
      put('deliverable/game.js', '// game', first)
      put('deliverable/DESIGN.md', '# 做法说明', first)
      put('deliverable/QA.md', '# 验收记录', first)
      put('deliverable/README.md', '# 说明', first)
      put('deliverable/vendor/three.min.js', 'x'.repeat(669_884), first)
      put('deliverable/vendor/THREE-LICENSE.txt', 'MIT', first)
      put('梵高的小镇-源码.zip', 'x'.repeat(16_000), first)
      // 第二轮里写的（成果卡的时间窗到这一轮最后一条消息为止，写在之后的不算这一轮）
      put('梵高的小镇-介绍.pptx', 'x'.repeat(482_000), T2 + 110_000)

      await page.evaluate(async teamId => { await (window as unknown as Stores).__chatStore.getState().newConversationInTeam(teamId, undefined, '梵高小镇游戏开发') }, teamId)
      const zipPath = join(shared, '梵高的小镇-源码.zip')
      const turn1 = [
        { id: 'u1', role: 'user', content: '帮我做一个叫《梵高的小镇》的网页小游戏：玩家扮演梵高，在 3D 小镇里探索他的作品、解谜闯关。', timestamp: T1 },
        tool('t1', 'update_todos', T1 + 20_000, '任务清单已更新（0/3 完成）'),
        tool('t2', 'manage_team', T1 + 40_000, '成员「游戏制作」已建好并加入名单'),
        tool('t3', 'subagent', T1 + 200_000, '做了什么：实现 3D 小镇、三处谜题和通关', { profile: '游戏制作', usage: { turns: 12 }, messages: [] }),
        tool('t4', 'subagent', T1 + 320_000, '逐条验收：7 条通过 5 条，2 条没法验', { profile: '独立验收', usage: { turns: 9 }, messages: [] }),
        tool('t5', 'render_artifact', T1 + 350_000, '渲染干净：无 console 错误'),
        {
          id: 'a1', role: 'assistant', timestamp: T1 + 6 * 60_000 + 5000,
          content: `已做出第一版 **《梵高的小镇》**：可以在 3D 小镇里走动，找到调色盘后依次解开花园、卧室、星夜三处谜题，打开北端的晨光之门通关。\n\n[下载源码](computer://${encodeURI(zipPath)})\n\n**验收说明：**独立验收员全程徒步通关；系统级断网、房屋碰撞两条没法验。本地预览地址 **http://127.0.0.1:4173/**。用 WASD 移动、E 互动。\n\n**这一版没做的**\n\n- 梵高全部作品的逐件收录，目前是六件代表作\n- 油画笔触、音效和存档`
        }
      ]
      const turn2 = [
        { id: 'u2', role: 'user', content: '不错。再出一份给朋友看的介绍 PPT。', timestamp: T2 },
        tool('t6', 'subagent', T2 + 120_000, '做了什么：8 页介绍', { profile: '游戏制作', usage: { turns: 6 }, messages: [] }),
        { id: 'a2', role: 'assistant', content: '介绍 PPT 做好了，共 8 页：玩法、三处谜题、六件作品和操作说明各占一到两页。', timestamp: T2 + 130_000 }
      ]
      await setMessages(page, [...turn1, ...turn2])
      await expect(page.getByTestId('turn-outputs-card')).toHaveCount(2, { timeout: 15_000 })
      await expect(page.getByTestId('turn-output-deliverable').first()).toContainText('梵高的小镇')
      await page.waitForTimeout(700)
      await page.screenshot({ path: join(ARTIFACTS, '01-team-done.png') })
      // 团队总览（中栏）单独裁一张
      await page.getByTestId('team-overview').screenshot({ path: join(ARTIFACTS, `${SHOT}10-team-overview.png`) })

      // 第一轮的成果：回复里给了链接的压缩包排最前，网页用标题当名字；其余文件收着
      const firstCard = page.getByTestId('turn-outputs-card').first()
      await firstCard.scrollIntoViewIfNeeded()
      const rows = await firstCard.getByTestId('turn-output-deliverable').allInnerTexts()
      console.log(`[观感] 第一轮成果：${rows.map(row => row.replace(/\s+/g, ' ')).join(' | ')}`)
      expect(rows).toHaveLength(2)
      expect(rows[0]).toContain('源码.zip')
      expect(rows[1]).toContain('梵高的小镇')
      await firstCard.getByTestId('turn-outputs-others-toggle').click()
      await expect(firstCard.getByTestId('turn-output-other')).toHaveCount(7)
      await firstCard.getByTestId('turn-output-deliverable').nth(1).hover()
      await page.waitForTimeout(400)
      await page.screenshot({ path: join(ARTIFACTS, '02-team-first-turn-expanded.png') })
      // 加粗紧贴中文标点：不许把星号露在正文里
      expect(await page.locator('.sw-chat-prose').first().innerText()).not.toContain('**')

      // ── 执行中：交接给成员，走真的进度事件 ──
      const cid = await page.evaluate(() => (window as unknown as Stores).__chatStore.getState().activeConversationId)
      await setMessages(page, [...turn1, { id: 'u3', role: 'user', content: '把卧室做成能走进去的室内。', timestamp: now - 150_000 }, tool('t7', 'update_todos', now - 140_000, '任务清单已更新（0/2 完成）')], true)
      const send = (channel: string, ...args: unknown[]): Promise<void> => app.evaluate(({ BrowserWindow }, { channel, args }) => {
        BrowserWindow.getAllWindows()[0].webContents.send(channel, ...args)
      }, { channel, args })
      await send('chat:tool-start', cid, 'subagent', 'tc-look')
      for (const [childTool, path] of [['read', '/x/DESIGN.md'], ['write', '/x/deliverable/game.js'], ['bash', undefined]] as const) {
        await send('chat:tool-progress', cid, 'subagent', 0, path, '游戏制作', childTool)
        await page.waitForTimeout(150)
      }
      await expect(page.getByTestId('handoff-live')).toContainText('游戏制作')
      await expect(page.getByTestId('handoff-live-step')).toHaveCount(3)
      await page.waitForTimeout(1300)
      await page.screenshot({ path: join(ARTIFACTS, '03-team-running-handoff.png') })
      await send('chat:tool-end', cid, 'subagent')
      await setMessages(page, [...turn1, ...turn2])

      // ── 暗色 ──
      await page.evaluate(() => (window as unknown as Stores).__appStore.getState().setTheme('dark'))
      await page.waitForTimeout(600)
      await page.screenshot({ path: join(ARTIFACTS, '04-team-done-dark.png') })
      await page.evaluate(() => (window as unknown as Stores).__appStore.getState().setTheme('light'))

      // ── 窄窗 ──
      await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setMinimumSize(360, 600); win.setSize(760, 900) })
      await page.waitForTimeout(800)
      await page.screenshot({ path: join(ARTIFACTS, '05-team-done-narrow.png') })
      await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1512, 900) })

      // ── 「作品」页：团队的成果也在（只列成果，不列过程文件）──
      await page.evaluate(() => (window as unknown as { __appStore: { getState(): { setActiveView(view: string): void } } }).__appStore.getState().setActiveView('artifacts'))
      await expect(page.getByTestId('output-center-item')).toHaveCount(3, { timeout: 10_000 })
      await expect(page.getByTestId('output-center')).toContainText('梵高的小镇')
      await expect(page.getByTestId('output-center')).not.toContainText('ACCEPTANCE')
      await page.waitForTimeout(400)
      await page.screenshot({ path: join(ARTIFACTS, '07-works-page.png') })
      await page.evaluate(() => (window as unknown as { __appStore: { getState(): { setActiveView(view: string): void } } }).__appStore.getState().setActiveView('chat'))

      // ── 普通对话：生成的文档 + 写下的网页算成果，只改代码的那一轮不出卡 ──
      await page.evaluate(async () => { await (window as unknown as Stores).__chatStore.getState().newConversation('general') })
      await setMessages(page, [
        { id: 'p1', role: 'user', content: '把这学期的家长会内容整理成一份 Word 通知，再做一个能直接发群里的网页版。', timestamp: now - 400_000 },
        tool('p2', 'generate_document', now - 380_000, '已生成 Word「家长会通知」', { filePath: '/Users/demo/outputs/家长会通知.docx', fileName: '家长会通知.docx', fileType: 'docx', fileSize: 48_213, title: '家长会通知' }),
        tool('p3', 'write', now - 360_000, 'Successfully wrote 5120 bytes', { path: '/Users/demo/outputs/家长会通知.html' }),
        tool('p4', 'write', now - 350_000, 'Successfully wrote 300 bytes', { path: '/Users/demo/outputs/notes.md' }),
        { id: 'p5', role: 'assistant', content: '两份都做好了：Word 通知一页，包含时间、地点、议程和回执；网页版内容相同，手机上打开不用缩放。', timestamp: now - 340_000 },
        { id: 'p6', role: 'user', content: '顺手把我项目里的 utils.ts 的命名理一下。', timestamp: now - 200_000 },
        tool('p7', 'write', now - 190_000, 'Successfully wrote 900 bytes', { path: '/Users/demo/project/utils.ts' }),
        { id: 'p8', role: 'assistant', content: '理好了：三个函数改成了动词开头的名字，调用处一并更新。', timestamp: now - 180_000 }
      ])
      await expect(page.getByTestId('turn-outputs-card')).toHaveCount(1, { timeout: 10_000 })
      await expect(page.getByTestId('turn-output-deliverable')).toHaveCount(2)
      await page.waitForTimeout(600)
      await page.screenshot({ path: join(ARTIFACTS, '06-chat-done.png') })

      // ── 过程清单里的各种卡片（专注关掉 = 过程铺开）+ 一张待确认的权限卡 + 团队目录栏 ──
      await page.evaluate(async () => { await (window as unknown as Stores).__chatStore.getState().newConversation('general') })
      const child = [
        { role: 'user', content: '审查 utils.ts 的命名' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/Users/demo/project/src/utils.ts' } }] },
        { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'export const fmt = (n: number) => n.toFixed(2)' }] },
        { role: 'assistant', content: [{ type: 'text', text: '命名没有问题，建议把 fmt 改成 formatAmount。' }] }
      ]
      await setMessages(page, [
        { id: 'g1', role: 'user', content: '检查一下项目，把金额格式化函数理顺，出一份说明。', timestamp: now - 500_000 },
        tool('g2', 'update_todos', now - 490_000, '任务清单已更新（0/3 完成）：\n◐ 看现状\n☐ 改名\n☐ 出说明'),
        tool('g3', 'read', now - 480_000, 'export const fmt = (n: number) => n.toFixed(2)', { path: '/Users/demo/project/src/utils.ts' }),
// 所有者 2026-11-13 截图里的那几样：带内部 id 的建成员结果、连着几条命令（两条没成功、一条下载进度表）
        tool('g4a', 'manage_team', now - 478_000, '成员「游戏验收员」已建好并加入名单（pal_id: 5c4034b9-4665-4e1d-9d53-1f2a3b4c5d6e，头像：pencil / slate+amber / circle）。交接给它时 subagent 的 pal 填这个 id。'),
        tool('g4b', 'bash', now - 476_000, '(no output)\n\nCommand exited with code 1', { command: "mkdir -p deliverable; cat > ACCEPTANCE.md <<'EOF' # 验收 1. deliverable/index.html 可 file 离线打开" }),
        tool('g4c', 'bash', now - 474_000, '  % Total    % Received % Xferd  Average Speed   Time\n  0     0    0     0    0     0      0      0 --:--:-- --:--:--\ncurl: (22) The requested URL returned error: 403\n\nCommand exited with code 22', { command: 'curl -L --fail https://cdn.jsdelivr.net/npm/three@0.160.1/build/three.min.js -o deliverable/three.min.js' }),
        tool('g4', 'bash', now - 470_000, 'PASS  tests/utils.test.ts\n  3 passed\n[exit code: 0]', { command: 'npm test -- utils' }),
        tool('g5', 'execute_code', now - 460_000, '1234.50', { code: 'print(f"{1234.5:.2f}")', language: 'python', exitCode: 0, stdout: '1234.50', stderr: '', elapsed: 180, description: '验证两位小数' }),
        tool('g6', 'subagent', now - 440_000, '命名没有问题，建议把 fmt 改成 formatAmount。', { profile: '代码审查', modelId: 'gpt-6.1-terra', usage: { turns: 4, input: 32_000, output: 5200, cost: 0.031 }, task: '审查 utils.ts 的命名', messages: child }),
        { ...tool('g7', 'edit', now - 430_000, 'Successfully replaced text', { path: '/Users/demo/project/src/utils.ts' }), toolDiff: '-export const fmt = (n: number) => n.toFixed(2)\n+export const formatAmount = (n: number) => n.toFixed(2)' },
        tool('g8', 'generate_document', now - 420_000, '已生成 Word「金额格式化说明」', { filePath: '/Users/demo/outputs/金额格式化说明.docx', fileName: '金额格式化说明.docx', fileType: 'docx', fileSize: 21_400, title: '金额格式化说明' }),
        tool('g9', 'generate_document', now - 415_000, '改动摘要\n---\n把 `fmt` 改名为 `formatAmount`，调用处 3 处同步更新。', { filePath: '/Users/demo/outputs/改动摘要.md', fileType: 'md', title: '改动摘要' }),
        { id: 'g10', role: 'assistant', content: '理顺了：`fmt` 改名为 `formatAmount`，三处调用同步更新，测试 3 条全过。', timestamp: now - 400_000 },
        { id: 'g11', role: 'user', content: '把 tmp 里的旧构建清掉。', timestamp: now - 100_000 },
        { id: 'g12', role: 'assistant', content: '请求执行操作：bash', messageKind: 'permission_request', timestamp: now - 90_000, permissionStatus: 'pending', permissionRequest: { requestId: 'look-1', tool: 'bash', args: { command: 'rm -rf ./tmp/build-old' }, reason: '删除文件：这条命令会删掉 ./tmp/build-old 下的全部内容' } }
      ])
      // 那条权限请求还在等人点头：登记在册，输入框上方才会摆出「需要你」卡（不在册的 pending 是没人等的旧请求）
      await page.evaluate(() => {
        const store = (window as unknown as { __chatStore: { getState(): { messages: Array<{ permissionRequest?: { requestId: string } }>; addInlinePermission(request: unknown): void } } }).__chatStore
        const pending = store.getState().messages.find(message => message.permissionRequest?.requestId === 'look-1')
        if (pending?.permissionRequest) store.getState().addInlinePermission(pending.permissionRequest)
      })
      const focus = page.getByTestId('focus-stream-toggle')
      if (await focus.getAttribute('aria-pressed') === 'true') await focus.click()
      await page.waitForTimeout(700)
      await page.screenshot({ path: join(ARTIFACTS, `${SHOT}08-process-cards.png`) })
      // 连着的几条命令并成了一行；内部 id 不上屏；点开那一组才看得到每条命令
      await expect(page.getByTestId('process-command-group')).toContainText('3 条')
      await expect(page.getByTestId('process-command-group')).toContainText('2 条未成功')
      expect(await page.getByTestId('chat-scroll').innerText()).not.toContain('pal_id')
      expect(await page.getByTestId('chat-scroll').innerText()).not.toContain('curl')
      // 文件行不摆完整路径；运行代码的输出点开才有
      expect(await page.getByTestId('chat-scroll').innerText()).not.toContain('/Users/demo/project')
      expect(await page.getByTestId('chat-scroll').innerText()).not.toContain('1234.50')
      await expect(page.getByTestId('code-execution-card')).toContainText('验证两位小数')
      await page.getByTestId('process-command-group').locator('button').first().click()
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, `${SHOT}12-commands-expanded.png`) })
      await page.getByTestId('process-command-group').locator('button').first().click()
      await page.getByTestId('subagent-card-header').first().hover()
      await page.getByTestId('subagent-card-header').first().click()
      await page.waitForTimeout(500)
      // 先滚到底再滚回顶：位置真的变了才有滚动事件，「回到最新」才会出现
      await page.getByTestId('chat-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
      await page.waitForTimeout(200)
      await page.getByTestId('chat-scroll').evaluate(el => { el.scrollTop = 0 })
      await expect(page.getByTestId('jump-to-latest')).toBeVisible({ timeout: 5000 })
      await page.screenshot({ path: join(ARTIFACTS, `${SHOT}09-subagent-expanded.png`) })
      // 等你点头的那张卡在输入框上方（会删文件 → 主操作是红的，不给「本次对话都允许」）：回到最新再拍
      await page.getByTestId('jump-to-latest').click()
      await page.waitForTimeout(500)
      await expect(page.getByTestId('needs-you-card')).toHaveAttribute('data-kind', 'permission')
      await expect(page.getByTestId('needs-you-allow-session')).toHaveCount(0)
      await page.screenshot({ path: join(ARTIFACTS, `${SHOT}11-permission-card.png`) })
      if (await focus.getAttribute('aria-pressed') === 'false') await focus.click()
    } finally {
      await dispose()
    }
  })
})
