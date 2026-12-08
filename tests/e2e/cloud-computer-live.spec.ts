import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronExecutablePath } from './helpers'
import { drivePermissions, lastReply, send, toolTrail, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 云电脑真机真模型验收（第 2e 段）：真 App、真模型、真 E2B，一条对话从头走到尾——
 *   欢迎页打开云朵 → 发第一条 → 云上开机，AI 用 write / bash / grep / find / ls / execute_code 在云上干活
 *   → 关掉云朵（对话自己那台马上休眠）→ 让 AI 跑 uname，应当回到本机（Darwin）
 *   → 再打开 → 读第一轮写的文件，应当还在（休眠叫醒后文件都在）→ 删掉对话，云电脑跟着删掉。
 *
 * key 的来路（所有者 2026-09-28 定的）：测试脚本不读 App 的配置文件。这里起一个临时 HOME，
 * 只在里面放一个指向本机 App 配置的链接——读它的是 App 自己，脚本从头到尾不打开它；
 * 会话、记忆、定时任务、审计日志都落在临时 HOME 里，跑完连目录删掉，不碰本机的 App 数据。
 *
 * 会开机、花模型额度和一点 E2B 额度（一次约几分钟），默认跳过：
 *   OPENPIPAL_CLOUD_LIVE=1 npx playwright test cloud-computer-live
 * 跑前先 npx electron-vite build（测的是 out/ 里的构建产物）。产物在 tests/artifacts/cloud-computer-live/
 */
const ON = process.env.OPENPIPAL_CLOUD_LIVE === '1'
const ARTIFACTS = 'tests/artifacts/cloud-computer-live'
const DEMO = '/home/user/openpipal-demo'

const TASK_ON_CLOUD = [
  '请在云电脑上完成下面几步，每一步都用我指定的工具，不要合并，也不要换别的工具：',
  `1. 用 write 工具创建 ${DEMO}/hello.py，内容：打印 "hello from cloud"，再打印 platform.platform()。`,
  `2. 用 bash 运行 python3 ${DEMO}/hello.py。`,
  `3. 用 grep 工具在 ${DEMO} 里搜 hello。`,
  `4. 用 find 工具在 ${DEMO} 里找 *.py。`,
  `5. 用 ls 工具列出 ${DEMO}。`,
  '6. 用 execute_code 工具跑一段 python：print(6*7)。',
  `7. 用 bash 运行：whoami; echo from-bash > ${DEMO}/by-bash.txt`,
  `8. 用 edit 工具把 ${DEMO}/by-bash.txt 里的 from-bash 改成 edited-by-tool，再用 bash 运行 cat ${DEMO}/by-bash.txt。`,
  '最后把每一步的原始输出原样列给我。'
].join('\n')
const TASK_BACK_LOCAL = '用 bash 跑一下 uname -s，把输出原样告诉我。'
const TASK_AFTER_WAKE = `用 read 工具读一下 ${DEMO}/hello.py，把第一行原样告诉我。`

type LiveWindow = StoreWindow & {
  __chatStore?: { getState(): { activeConversationId: string | null; messages: Array<{ role: string; content: unknown; messageKind?: string; toolName?: string }> } }
}

async function conversationId(page: Page): Promise<string> {
  return page.evaluate(() => (window as LiveWindow).__chatStore!.getState().activeConversationId || '')
}

async function runtimeNotes(page: Page): Promise<string[]> {
  return page.evaluate(() => ((window as LiveWindow).__chatStore!.getState().messages || [])
    .filter(m => m.messageKind === 'runtime-context')
    .map(m => {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      return text.split('\n').find(line => line.startsWith('云电脑：')) || ''
    }))
}

async function machineState(page: Page, id: string): Promise<string> {
  return page.evaluate(async (cid) => {
    const result = await window.api.cloudComputerStatus!(cid)
    return result.ok ? result.state : `error: ${result.message}`
  }, id)
}

async function turn(page: Page, text: string, permissions: string[], minutes = 5): Promise<{ reply: string; tools: Array<{ toolName: string; content: string }>; ms: number }> {
  const before = (await toolTrail(page)).length
  const started = Date.now()
  const deadline = started + minutes * 60_000
  void drivePermissions(page, permissions, deadline)
  await send(page, text)
  await waitForTurn(page, deadline)
  return { reply: await lastReply(page), tools: (await toolTrail(page)).slice(before), ms: Date.now() - started }
}

test.describe('云电脑 · 真机真模型', () => {
  test.skip(!ON, '会开机、花模型与 E2B 额度，默认不跑。OPENPIPAL_CLOUD_LIVE=1 npx playwright test cloud-computer-live')
  test.setTimeout(15 * 60 * 1000)

  test('云上干活 → 关掉回本机 → 再开文件还在 → 删对话删机器', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const home = await mkdtemp(join(tmpdir(), 'openpipal-cloud-live-'))
    await mkdir(join(home, '.openpipal'), { recursive: true })
    // 只放一个链接：App 读自己的配置（模型与云电脑的 key 都在里面），脚本不打开它
    await symlink(join(homedir(), '.openpipal', 'config.json'), join(home, '.openpipal', 'config.json'))
    const app = await electron.launch({
      executablePath: electronExecutablePath(),
      args: [process.cwd()],
      env: { ...process.env, HOME: home, OPENPIPAL_ISOLATED_HOME: home, OPENPIPAL_DISABLE_APP_TRACKING: '1', OPENPIPAL_HTTP_PORT: '3144' }
    })
    const report: Record<string, unknown> = {}
    const permissions: string[] = []
    let cid = ''
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })

      // ① 欢迎页打开云朵：还没有对话，只记下选择
      const toggle = page.getByTestId('cloud-computer-toggle')
      await toggle.click()
      await expect(toggle).toHaveAttribute('data-on', 'true')
      await page.screenshot({ path: join(ARTIFACTS, '01-welcome-on.png') })

      // ② 第一条：云上开机、AI 在云上干活。开机中那一刻截一张真的
      const first = turn(page, TASK_ON_CLOUD, permissions)
      const booting = await expect(toggle).toHaveAttribute('data-machine', 'booting', { timeout: 30_000 }).then(() => true, () => false)
      if (booting) await page.screenshot({ path: join(ARTIFACTS, '02-booting.png') })
      const cloudTurn = await first
      cid = await conversationId(page)
      await expect(toggle).toHaveAttribute('data-machine', 'running', { timeout: 30_000 })
      await page.screenshot({ path: join(ARTIFACTS, '03-cloud-turn.png') })
      report.cloudTurn = { ...cloudTurn, sawBooting: booting }
      const cloudTools = cloudTurn.tools.map(t => t.toolName)
      console.log(`[云电脑·真机] 第一轮 ${cloudTurn.ms}ms，用到的工具：${cloudTools.join(', ')}`)
      const bashOutput = cloudTurn.tools.filter(t => t.toolName === 'bash').map(t => t.content).join('\n')
      expect(bashOutput, '脚本应当在云上的 Linux 里跑').toContain('hello from cloud')
      expect(bashOutput).toContain('Linux')
      for (const name of ['write', 'bash', 'grep', 'find', 'ls', 'execute_code', 'edit']) {
        expect(cloudTools, `这一轮没用到 ${name}`).toContain(name)
      }
      const codeOutput = cloudTurn.tools.filter(t => t.toolName === 'execute_code').map(t => t.content).join('\n')
      expect(codeOutput, 'execute_code 应当在云上跑通').toContain('42')
      // 命令建的文件，文件工具改得动（两边是同一个用户）
      expect(bashOutput, 'bash 建的文件 edit 应当改得动').toContain('edited-by-tool')
      const blocked = cloudTurn.tools.filter(t => /禁止|不在允许的工作目录|系统沙箱未启用/.test(t.content))
      expect(blocked, '云上的调用不该被本机的闸门拦下').toEqual([])

      // ③ 关掉云朵：对话自己那台马上休眠；下一轮回到本机
      await toggle.click()
      await expect(toggle).toHaveAttribute('data-on', 'false')
      let state = ''
      for (let i = 0; i < 30 && state !== 'paused'; i++) {
        state = await machineState(page, cid)
        if (state !== 'paused') await page.waitForTimeout(2000)
      }
      report.stateAfterOff = state
      expect(state, '关掉开关后应当马上休眠').toBe('paused')
      const localTurn = await turn(page, TASK_BACK_LOCAL, permissions)
      report.localTurn = localTurn
      await page.screenshot({ path: join(ARTIFACTS, '04-back-local.png') })
      const localBash = localTurn.tools.filter(t => t.toolName === 'bash').map(t => t.content).join('\n')
      expect(localBash, '关掉后应当在本机（macOS）跑').toContain('Darwin')

      // ④ 再打开：叫醒原来那台，第一轮写的文件还在
      await toggle.click()
      await expect(toggle).toHaveAttribute('data-machine', 'running', { timeout: 60_000 })
      const wakeTurn = await turn(page, TASK_AFTER_WAKE, permissions)
      report.wakeTurn = wakeTurn
      await page.screenshot({ path: join(ARTIFACTS, '05-after-wake.png') })
      const readOutput = wakeTurn.tools.filter(t => t.toolName === 'read').map(t => t.content).join('\n')
      // 模型可能只读第一行（import platform），只要读到的是那份文件就算数
      expect(readOutput, '叫醒后第一轮写的文件应当还在').toMatch(/import platform|hello from cloud/)
      expect(readOutput).not.toMatch(/not found|No such file/i)

      report.runtimeNotes = await runtimeNotes(page)
      console.log(`[云电脑·真机] 每轮告诉 AI 的那句：\n${(report.runtimeNotes as string[]).join('\n')}`)
      expect(report.runtimeNotes).toEqual([
        expect.stringContaining('刚开了一台新的'),
        expect.stringContaining('关着'),
        expect.stringContaining('还是之前那台')
      ])

      // ⑤ 删对话：云电脑跟着删掉（登记在临时 HOME 里，只存机器 id）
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
      cid = ''
    } finally {
      report.permissionCards = permissions
      writeFileSync(join(ARTIFACTS, 'report.json'), JSON.stringify(report, null, 2))
      if (cid) {
        // 中途失败：让 App 自己把这条对话连同云电脑删掉，别留一台机器在账上
        const page = app.windows()[0]
        await page?.evaluate(async (id) => { await window.api.deleteConversation(id) }, cid).catch(() => undefined)
        await page?.waitForTimeout(8000).catch(() => undefined)
      }
      await app.close().catch(() => undefined)
      await rm(home, { recursive: true, force: true })
    }
  })
})
