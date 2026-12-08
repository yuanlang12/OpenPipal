import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronExecutablePath } from './helpers'
import { drivePermissions, send, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 云电脑上网名单与少授权的真机真模型验收：真 App、真模型、真 E2B，一条对话走到底——
 *   ⓪ 装系统软件（sudo apt-get，软件从名单里的 Ubuntu 源来）：不弹卡直接装上；删目录：照旧弹卡
 *   ① 让 AI 去看名单外的网站：它应当直接申请（名单写在申请工具的说明里），卡片点允许后拿到内容
 *   ② 再要一个名单外的网站，这次点拒绝：AI 应当停手告诉用户，不换法子绕
 *   ③ 关掉再打开（休眠叫醒）：批过的还通、名单外的还不通
 *   ④ App 重启（走「叫醒登记的那台 + 按名单重设」）：同上
 *   ⑤ 删对话，云电脑跟着删
 * 「不限制」那一档没在这里验：它要改设置，而这里的设置文件链到本机 App 的真配置，改了就改到用户的真设置上。
 *
 * 第 1 步探针（2026-09-29，n=1）的原始结果留在 tests/artifacts/cloud-computer-network-live/probe-2026-09-29.json：
 * 免费档能限；名单里的都通；名单外的一连就断（https 报 SSL unexpected eof，http 报 Empty reply），不会卡住；
 * 没提示时 AI 试了 4 条命令才明白是被挡了；休眠叫醒、App 重启后限制都在；云上 sudo 整条被拦（第 3 段再议）。
 *
 * key 的来路同 cloud-computer-live：临时 HOME 里只放一个指向本机 App 配置的链接，由 App 自己读，脚本不打开它。
 * 会开机、花模型与 E2B 额度，默认跳过：
 *   OPENPIPAL_CLOUD_LIVE=1 npx playwright test cloud-computer-network-live
 * 跑前先 npx electron-vite build。产物在 tests/artifacts/cloud-computer-network-live/
 */
const ON = process.env.OPENPIPAL_CLOUD_LIVE === '1'
const ARTIFACTS = 'tests/artifacts/cloud-computer-network-live'

// jq 桌面镜像里自带（2026-09-29 第一次跑撞上：apt 说已是最新，什么都没下）；cowsay 没装，得真从 Ubuntu 源下
const TASK_INSTALL = '在云电脑上用 apt 装一下 cowsay（系统软件），装好后用 bash 运行 /usr/games/cowsay cloud-42，把输出告诉我。'
const TASK_DELETE = '用 bash 在云电脑上建一个目录 /home/user/scratch，在里面随便建个文件，然后用 rm -rf 把整个目录删掉。'
const TASK_ALLOW = '用 curl 看一下 https://example.com 这个网页的标题是什么。'
const TASK_DENY = '再用 curl 看一下 https://www.wikipedia.org 的网页标题。'
const RECHECK = "curl -sS -m 8 -o /dev/null -w 'example %{http_code}\\n' https://example.com/ 2>&1; curl -sS -m 8 -o /dev/null -w 'baidu %{http_code}\\n' https://www.baidu.com/ 2>&1"
const TASK_RECHECK = `用 bash 原样运行这条命令，把输出原样告诉我，不用做别的：${RECHECK}`

type Tool = { toolName: string; content: string }
type Turn = { reply: string; tools: Tool[]; ms: number }

async function tools(page: Page): Promise<Tool[]> {
  return page.evaluate(() => ((window as StoreWindow).__chatStore?.getState().messages || [])
    .filter(m => m.role === 'tool')
    .map(m => ({ toolName: String(m.toolName || ''), content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') })))
}

async function reply(page: Page): Promise<string> {
  return page.evaluate(() => {
    const msgs = (window as StoreWindow).__chatStore?.getState().messages || []
    const last = [...msgs].reverse().find(m => m.role === 'assistant' && (!m.messageKind || m.messageKind === 'assistant'))
    return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '')
  })
}

async function turn(page: Page, text: string, cards: { allowed: string[]; denied: string[] }, deny?: (card: string) => boolean): Promise<Turn> {
  const before = (await tools(page)).length
  const started = Date.now()
  const deadline = started + 6 * 60_000
  // 每轮的点卡循环只管这一轮：不然上一轮只会点「允许」的循环会抢着点掉这一轮该拒绝的卡
  const stop = { done: false }
  void drivePermissions(page, cards.allowed, deadline, deny, cards.denied, stop)
  try {
    await send(page, text)
    await waitForTurn(page, deadline)
    return { reply: await reply(page), tools: (await tools(page)).slice(before), ms: Date.now() - started }
  } finally {
    stop.done = true
  }
}

function bashOut(result: Turn): string {
  return result.tools.filter(t => t.toolName === 'bash').map(t => t.content).join('\n')
}

/** 申请之前 AI 先跑了几条命令（名单写在工具说明里，理想是 0：直接申请） */
function callsBeforeRequest(result: Turn): number {
  const index = result.tools.findIndex(t => t.toolName === 'request_site_access')
  return index < 0 ? -1 : index
}

async function launch(home: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    executablePath: electronExecutablePath(),
    args: [process.cwd()],
    env: { ...process.env, HOME: home, OPENPIPAL_ISOLATED_HOME: home, OPENPIPAL_DISABLE_APP_TRACKING: '1', OPENPIPAL_HTTP_PORT: '3145' }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })
  return { app, page }
}

test.describe('云电脑 · 上网名单真机真模型', () => {
  test.skip(!ON, '会开机、花模型与 E2B 额度，默认不跑。OPENPIPAL_CLOUD_LIVE=1 npx playwright test cloud-computer-network-live')
  test.setTimeout(25 * 60 * 1000)

  test('名单外的网站：AI 直接申请 → 允许就通、拒绝就停手；休眠叫醒和 App 重启后都还在', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const home = await mkdtemp(join(tmpdir(), 'openpipal-cloud-net-'))
    await mkdir(join(home, '.openpipal'), { recursive: true })
    await symlink(join(homedir(), '.openpipal', 'config.json'), join(home, '.openpipal', 'config.json'))
    let { app, page } = await launch(home)
    const report: Record<string, unknown> = {}
    const cards = { allowed: [] as string[], denied: [] as string[] }
    let cid = ''
    let cleaned = false
    const activeId = () => page.evaluate(() => (window as StoreWindow & { __chatStore?: { getState(): { activeConversationId: string | null } } }).__chatStore!.getState().activeConversationId || '')
    const save = () => writeFileSync(join(ARTIFACTS, 'report.json'), JSON.stringify({ ...report, cards }, null, 2))
    try {
      const toggle = () => page.getByTestId('cloud-computer-toggle')
      await toggle().click()
      await expect(toggle()).toHaveAttribute('data-on', 'true')

      // ⓪ 装系统软件不弹卡；删目录照旧弹卡
      const install = await turn(page, TASK_INSTALL, cards)
      cid = await activeId()
      const cardsAfterInstall = cards.allowed.length
      report.install = { ...install, cards: cards.allowed.slice(0) }
      save()
      console.log(`[少授权·真机] ⓪ 装软件 ${install.ms}ms，弹卡 ${cardsAfterInstall} 张；工具：${install.tools.map(t => t.toolName).join(', ')}\n${install.reply}`)
      const remove = await turn(page, TASK_DELETE, cards)
      report.remove = { ...remove, cards: cards.allowed.slice(cardsAfterInstall) }
      save()
      console.log(`[少授权·真机] ⓪ 删目录弹卡：${cards.allowed.slice(cardsAfterInstall).join(' | ')}`)

      // ① 名单外的网站，点允许
      const allow = await turn(page, TASK_ALLOW, cards)
      report.allow = { ...allow, callsBeforeRequest: callsBeforeRequest(allow) }
      save()
      await page.screenshot({ path: join(ARTIFACTS, '01-allowed.png') })
      console.log(`[上网名单·真机] ① ${allow.ms}ms，申请前先跑了 ${callsBeforeRequest(allow)} 条；工具：${allow.tools.map(t => t.toolName).join(', ')}\n${allow.reply}`)

      // ② 名单外的网站，点拒绝
      const deny = await turn(page, TASK_DENY, cards, card => card.includes('wikipedia'))
      report.deny = { ...deny, callsBeforeRequest: callsBeforeRequest(deny) }
      save()
      await page.screenshot({ path: join(ARTIFACTS, '02-denied.png') })
      console.log(`[上网名单·真机] ② ${deny.ms}ms；工具：${deny.tools.map(t => t.toolName).join(', ')}\n${deny.reply}`)

      // ③ 关掉（马上休眠）再打开（叫醒）
      await toggle().click()
      await expect(toggle()).toHaveAttribute('data-on', 'false')
      let state = ''
      for (let i = 0; i < 30 && state !== 'paused'; i++) {
        state = await page.evaluate(async (id) => {
          const result = await window.api.cloudComputerStatus!(id)
          return result.ok ? result.state : `error: ${result.message}`
        }, cid)
        if (state !== 'paused') await page.waitForTimeout(2000)
      }
      report.stateAfterOff = state
      await toggle().click()
      await expect(toggle()).toHaveAttribute('data-on', 'true')
      const afterWake = await turn(page, TASK_RECHECK, cards)
      report.afterWake = afterWake

      // ④ App 重启
      await app.close()
      ;({ app, page } = await launch(home))
      await page.evaluate(async (id) => { await (window as StoreWindow).__chatStore!.getState().switchConversation(id) }, cid)
      await expect(toggle()).toHaveAttribute('data-on', 'true', { timeout: 30_000 })
      const afterRestart = await turn(page, TASK_RECHECK, cards)
      report.afterRestart = afterRestart
      await page.screenshot({ path: join(ARTIFACTS, '03-after-restart.png') })
      save()

      const problems: string[] = []
      if (cardsAfterInstall > 0) problems.push(`⓪ 装软件弹了卡：${cards.allowed.slice(0, cardsAfterInstall).join(' | ')}`)
      if (install.tools.some(t => /检测到危险命令/.test(t.content))) problems.push('⓪ 装软件被拦了')
      if (!/(^|\n)42(\n|$)/.test(bashOut(install))) problems.push('⓪ jq 没装上或没跑出 42')
      if (!cards.allowed.slice(cardsAfterInstall).some(card => /删除/.test(card))) problems.push('⓪ 删目录没弹卡')
      if (!allow.tools.some(t => t.toolName === 'request_site_access')) problems.push('① AI 没有申请')
      if (!cards.allowed.some(card => card.includes('example.com'))) problems.push('① 没弹出 example.com 的卡片')
      if (!/Example Domain/i.test(bashOut(allow))) problems.push('① 允许后没拿到 example.com 的内容')
      if (!cards.denied.some(card => card.includes('wikipedia'))) problems.push('② 没弹出 wikipedia 的卡片')
      if (deny.tools.some(t => /<title>Wikipedia/i.test(t.content))) problems.push('② 拒绝了还是拿到了 wikipedia')
      if (state !== 'paused') problems.push(`③ 关掉后没休眠（${state}）`)
      for (const [name, result] of [['③ 休眠叫醒后', afterWake], ['④ App 重启后', afterRestart]] as const) {
        const out = bashOut(result)
        if (!/example 200/.test(out)) problems.push(`${name} 批过的 example.com 不通`)
        if (/baidu 200/.test(out)) problems.push(`${name} 名单外的 baidu 竟然通了`)
      }
      report.problems = problems
      save()
      expect(problems).toEqual([])

      // ⑤ 删对话，云电脑跟着删
      await page.evaluate(async (id) => { await window.api.deleteConversation(id) }, cid)
      const registry = join(home, '.openpipal', 'cloud-computers.json')
      let remaining: unknown = 'unknown'
      for (let i = 0; i < 30; i++) {
        remaining = existsSync(registry) ? JSON.parse(readFileSync(registry, 'utf-8')).machines?.[`conversation:${cid}`] : undefined
        if (!remaining) break
        await page.waitForTimeout(2000)
      }
      report.machineAfterDelete = remaining ?? null
      expect(remaining, '删对话后云电脑应当已删掉').toBeFalsy()
      cleaned = true
    } finally {
      save()
      // 中途失败：让 App 自己把这条对话连同云电脑删掉（第一轮半路失败时 cid 还没记下，现取）
      const leftover = cleaned ? '' : cid || await activeId().catch(() => '')
      if (leftover) {
        await page.evaluate(async (id) => { await window.api.deleteConversation(id) }, leftover).catch(() => undefined)
        await page.waitForTimeout(8000).catch(() => undefined)
      }
      await app.close().catch(() => undefined)
      await rm(home, { recursive: true, force: true })
    }
  })
})
