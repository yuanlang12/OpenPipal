#!/usr/bin/env node
/* global console, process */
/**
 * 把团队交上来的网页游戏真的打开玩一段，留截图和报错——判"东西好不好"之前先亲眼看。
 * 用法：node scripts/bench/play-web-game.mjs <含 index.html 的目录> <截图前缀>
 * 起一个只在本机的静态服务（ES 模块在 file:// 下加载不了），用真浏览器打开，按住 W / A / D 走一走、按 E 互动。
 */
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'

const [dir, shot] = process.argv.slice(2)
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' }
const server = createServer(async (req, res) => {
  const rel = normalize(decodeURIComponent((req.url || '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '')
  try {
    const body = await readFile(join(dir, rel === '/' ? 'index.html' : rel))
    res.writeHead(200, { 'content-type': TYPES[extname(rel)] || (rel === '/' ? TYPES['.html'] : 'application/octet-stream') })
    res.end(body)
  } catch { res.writeHead(404); res.end('not found') }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/`

// 无头浏览器默认没有 WebGL，3D 页面会直接报错——开软件渲染
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
const errors = []
page.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 200)}`) })
page.on('requestfailed', r => errors.push(`requestfailed: ${r.url().slice(0, 120)}`))
await page.goto(url)
await page.waitForTimeout(3000)
await page.screenshot({ path: `${shot}-1-open.png` })
const text = async () => (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 400)
console.log('打开后页面文字：', await text())
// 进游戏。开场面板上的那颗按钮各家叫法不一样（开始 / 进入小镇 / 走进星夜 / 出发…），按名字猜总有漏的
// （2026-11-13 第二次：只认"开始 / 进入 / 探索"，八份作品里四份的「走进小镇」「走进星夜」没点到，试玩全程停在开场面板）。
// 所以不猜名字，看事实：画面正中间如果不是游戏画布而是别的东西挡着，就在挡着的那一层里找按钮点掉，最多三层。
// 「重新开始 / 重置」不点——点了等于把游戏刷回开场（同日第一次踩的坑）。
const NOT_START = /重新|重来|重置|再来|Restart|Reset|Replay/i
for (let layer = 0; layer < 3; layer++) {
  const label = await page.evaluate(notStart => {
    const pattern = new RegExp(notStart, 'i')
    const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
    if (!top || top.tagName === 'CANVAS') return null
    let root = top
    while (root.parentElement && root.parentElement !== document.body) root = root.parentElement
    const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' }
    const button = [...root.querySelectorAll('button, [role="button"], a, input[type="button"]')].find(el => visible(el) && !pattern.test(el.textContent || el.value || ''))
    if (!button) return null
    document.querySelectorAll('[data-bench-start]').forEach(el => el.removeAttribute('data-bench-start'))
    button.setAttribute('data-bench-start', '1')
    return (button.textContent || button.value || '').trim().slice(0, 20)
  }, NOT_START.source)
  if (label === null) break
  await page.locator('[data-bench-start]').click({ timeout: 4000 }).then(() => console.log(`点了开始类按钮「${label}」`), () => console.log(`开始类按钮「${label}」点不动（被别的东西挡着）`))
  await page.waitForTimeout(700)
}
await page.waitForTimeout(1000)
// 开场常有几句对白 / 引导弹层挡着：像玩家那样按几下继续键把它点过去（对所有参评作品一视同仁）
for (const key of ['e', 'e', 'e', ' ', 'Enter']) { await page.keyboard.press(key); await page.waitForTimeout(350) }
const hold = async (key, ms) => { await page.keyboard.down(key); await page.waitForTimeout(ms); await page.keyboard.up(key) }
await page.mouse.click(640, 400)
await hold('w', 2500)
await page.screenshot({ path: `${shot}-2-after-forward.png` })
console.log('按住 W 2.5 秒后：', await text())
await hold('a', 1200); await hold('w', 2000)
await page.keyboard.press('e')
await page.waitForTimeout(800)
await page.screenshot({ path: `${shot}-3-after-interact.png` })
console.log('转向再走、按 E 后：', await text())
await hold('d', 1500); await hold('w', 3000)
await page.keyboard.press('e')
await page.waitForTimeout(800)
await page.screenshot({ path: `${shot}-4-later.png` })
console.log('再走一段、按 E 后：', await text())
console.log('报错：', JSON.stringify(errors.slice(0, 10)))
await browser.close()
server.close()
