#!/usr/bin/env node
/* global console, process, document, window */
/**
 * launch-kit 题的确定性检查（不调模型）：页面能不能离线打开、有没有报错、窄屏溢不溢出、PPT 几页、
 * 落地页有没有通向 demo 的链接。看不出"好不好玩 / 好不好看"——那部分归评分表判分。
 * 用法：node scripts/bench/check-launch-kit.mjs <deliverable 目录> <截图前缀>
 */
import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [dir, shot] = process.argv.slice(2)
const out = {}
const browser = await chromium.launch()

async function openPage(rel, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, offline: true })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
  page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
  page.on('requestfailed', r => errors.push(`requestfailed: ${r.url().slice(0, 120)}`))
  await page.goto(pathToFileURL(join(dir, rel)).href)
  await page.waitForTimeout(1500)
  return { page, errors, ctx }
}

for (const [key, rel] of [['demo', 'demo/index.html'], ['landing', 'landing/index.html']]) {
  if (!existsSync(join(dir, rel))) { out[key] = { missing: true }; continue }
  const wide = await openPage(rel, 1280, 800)
  await wide.page.screenshot({ path: `${shot}-${key}-wide.png` })
  const info = await wide.page.evaluate(() => ({
    title: document.title,
    svg: document.querySelectorAll('svg').length,
    canvas: document.querySelectorAll('canvas').length,
    buttons: [...document.querySelectorAll('button, a')].map(e => (e.textContent || '').trim().slice(0, 20)).filter(Boolean).slice(0, 12),
    demoLinks: [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(h => /demo/.test(h || '')),
    emoji: (document.body.innerText.match(/\p{Extended_Pictographic}/gu) || []).length,
    text: document.body.innerText.length
  }))
  await wide.ctx.close()
  const narrow = await openPage(rel, 390, 844)
  await narrow.page.screenshot({ path: `${shot}-${key}-mobile.png` })
  const overflow = await narrow.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  await narrow.ctx.close()
  out[key] = { ...info, errors: wide.errors, mobileOverflow: overflow, bytes: readFileSync(join(dir, rel)).length }
}
await browser.close()

const deckDir = join(dir, 'deck')
const pptx = existsSync(deckDir) ? readdirSync(deckDir).find(name => name.endsWith('.pptx')) : null
if (pptx) {
  const listing = execFileSync('unzip', ['-Z1', join(deckDir, pptx)], { encoding: 'utf8' }).split('\n')
  out.deck = {
    file: pptx,
    slides: listing.filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length,
    images: listing.filter(name => /^ppt\/media\//.test(name)).length
  }
} else out.deck = { missing: true }
out.brand = existsSync(join(dir, 'brand.md')) ? { colors: [...new Set(readFileSync(join(dir, 'brand.md'), 'utf8').match(/#[0-9a-fA-F]{6}\b/g) || [])].length } : { missing: true }
console.log(JSON.stringify(out, null, 2))
