import { _electron as electron, expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { electronExecutablePath } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, toolTrail, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 设计助手做一支带素材、带声音的片头——整条链路的真机真模型验收：真 App、真模型、真沙箱、真上网、真导出。
 *   自己上网找一张能免费用的图、一段能免费用的配乐（上网申请卡点允许）→ 下进本会话素材目录 →
 *   用代码做动画（图做背景、配乐用 AudioSprite）→ 导出 mp4。
 * 判据落在磁盘上：素材目录里有图片和音频文件；导出的 mp4 里同时有画面和声音两条流。不看回话措辞。
 * 模型问问题（问卷）就回一句「按默认做」，最多追 4 轮。n=1 只说明这一次。
 * 真调模型、真上网，默认跳过：
 *   OPENPIPAL_VIDEO_LIVE=1 OPENPIPAL_LIVE_PRESET=deepseek-flash npx playwright test design-video-assets-live
 * **还没跑通过一次**：2026-11-27 首跑停在第三次模型请求——模型账号余额不足（402 Insufficient Balance），素材和成片都没产出。
 * 跑前先 npx electron-vite build；要系统里装着 ffmpeg / ffprobe。产物（含成片）在 tests/artifacts/design-video-assets-live/
 */
const ON = process.env.OPENPIPAL_VIDEO_LIVE === '1'
const ARTIFACTS = 'tests/artifacts/design-video-assets-live'
const DATA_DIR = '.openpipal'

const TASK = [
  '做一支 8 秒的宇宙主题片头视频，片名「星辰之旅」。',
  '背景用你自己在网上找的一张可以免费使用的银河或星空照片；',
  '再配一段你自己在网上找的可以免费使用的配乐（比如 Wikimedia Commons 上公有领域或 CC0 的音乐，只用其中 8 秒，结尾淡出）。',
  '做完直接导出 mp4，并告诉我图片和配乐各自的来源与授权。不用问我问题，都按你的判断来。'
].join('')
const NUDGE = '不用问了，都按你的默认判断做：找图、找配乐、做动画、导出 mp4，一次做完。'

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac'])

function list(dir: string): Array<{ name: string; bytes: number }> {
  return existsSync(dir) ? readdirSync(dir).map(name => ({ name, bytes: statSync(join(dir, name)).size })) : []
}

function streams(file: string): Array<{ codec_type: string; codec_name: string; duration?: string }> {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,duration', '-of', 'json', file], { encoding: 'utf8' })
  return JSON.parse(out).streams || []
}

test.describe('设计助手 · 自己找素材做带声音的片头（真机真模型）', () => {
  test.skip(!ON, '真调模型、真上网、真导出，默认不跑。OPENPIPAL_VIDEO_LIVE=1 npx playwright test design-video-assets-live')
  test.setTimeout(45 * 60 * 1000)

  test('找图 + 找配乐 → 动画 → 导出的 mp4 里有画面也有声音', async () => {
    const modelConfig = await realModelConfig()
    expect(modelConfig, '没有模型配置（OPENPIPAL_LIVE_PRESET 指向的预设要有 key）').not.toBeNull()
    mkdirSync(ARTIFACTS, { recursive: true })
    const home = await mkdtemp(join(tmpdir(), 'openpipal-video-live-'))
    const data = join(home, DATA_DIR)
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'config.json'), JSON.stringify({
      configVersion: 2, onboardingCompleted: true, appFollowingEnabled: false, modelConfig
    }, null, 2), 'utf8')
    const logPath = join(ARTIFACTS, 'run.log')
    writeFileSync(logPath, '')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* ignore */ } }

    const app = await electron.launch({
      executablePath: electronExecutablePath(),
      args: [process.cwd()],
      env: { ...process.env, HOME: home, OPENPIPAL_ISOLATED_HOME: home, OPENPIPAL_DISABLE_APP_TRACKING: '1', OPENPIPAL_HTTP_PORT: '3148' }
    })
    const onMain = (d: Buffer): void => { for (const line of String(d).split('\n')) if (line.trim()) say(`[main] ${line.trimEnd()}`) }
    app.process().stdout?.on('data', onMain)
    app.process().stderr?.on('data', onMain)
    const report: Record<string, unknown> = { model: (modelConfig as { model?: string }).model, task: TASK }
    const cards = { allowed: [] as string[], denied: [] as string[] }
    const save = (): void => writeFileSync(join(ARTIFACTS, 'report.json'), JSON.stringify({ ...report, cards }, null, 2))
    try {
      const page = await app.firstWindow()
      page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
      await page.waitForLoadState('domcontentloaded')
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })

      // 设计助手有前置页：输入框和开始键是 preflow 那一套
      await page.locator('button[title="设计助手"]').click()
      await expect(page.getByTestId('preflow-composer')).toBeVisible({ timeout: 10_000 })
      const deadline = Date.now() + 40 * 60_000
      const stop = { done: false }
      const isHomeScan = (card: string): boolean => /遍历主目录|全盘|find \/Users|find ~|find \/ /.test(card)
      void drivePermissions(page, cards.allowed, deadline, isHomeScan, cards.denied, stop)

      await page.getByTestId('preflow-input').first().fill(TASK)
      await page.getByTestId('preflow-start-btn').first().click()
      await waitForTurn(page, deadline)

      const cid = await page.evaluate(() => (window as StoreWindow & { __chatStore?: { getState(): { activeConversationId: string | null } } }).__chatStore!.getState().activeConversationId || '')
      const uploads = join(data, 'conversations', 'artifacts', cid, 'uploads')
      const outputs = join(data, 'outputs', cid)
      const mp4s = (): string[] => list(outputs).filter(f => extname(f.name).toLowerCase() === '.mp4').map(f => join(outputs, f.name))

      for (let round = 0; round < 4 && mp4s().length === 0; round++) {
        say(`[追问] 第 ${round + 1} 轮：还没有 mp4。上一条回话：${(await lastReply(page)).slice(0, 300)}`)
        await page.screenshot({ path: join(ARTIFACTS, `turn-${round + 1}.png`) })
        // 问卷面板开着时输入框可能被挡住：直接从对话输入框发
        await send(page, NUDGE)
        await waitForTurn(page, deadline)
      }
      stop.done = true

      const trail = await toolTrail(page)
      const assets = list(uploads)
      const videos = mp4s().map(file => ({ file, bytes: statSync(file).size, streams: streams(file) }))
      report.result = { cid, tools: trail.map(t => t.toolName), assets, videos, reply: await lastReply(page) }
      save()
      await page.screenshot({ path: join(ARTIFACTS, 'done.png') })
      for (const video of videos) copyFileSync(video.file, join(ARTIFACTS, `成片-${videos.indexOf(video) + 1}.mp4`))
      console.log(`[片头·真机] 工具：${trail.map(t => t.toolName).join(', ')}\n卡片：${cards.allowed.join(' | ')}\n素材：${JSON.stringify(assets)}\n成片：${JSON.stringify(videos)}\n${await lastReply(page)}`)

      expect(assets.some(f => IMAGE_EXT.has(extname(f.name).toLowerCase()) && f.bytes > 10_000), `素材目录里没有下载到图片：${JSON.stringify(assets)}`).toBe(true)
      expect(assets.some(f => AUDIO_EXT.has(extname(f.name).toLowerCase()) && f.bytes > 10_000), `素材目录里没有下载到音频：${JSON.stringify(assets)}`).toBe(true)
      expect(videos.length, '没有导出 mp4').toBeGreaterThan(0)
      const best = videos.find(v => v.streams.some(s => s.codec_type === 'audio')) ?? videos[0]
      expect(best.streams.some(s => s.codec_type === 'video'), `成片里没有画面：${JSON.stringify(best.streams)}`).toBe(true)
      expect(best.streams.some(s => s.codec_type === 'audio'), `成片里没有声音：${JSON.stringify(best.streams)}`).toBe(true)
    } finally {
      save()
      await app.close().catch(() => undefined)
    }
  })
})
