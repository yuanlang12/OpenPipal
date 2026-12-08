#!/usr/bin/env node
/**
 * 把图标规范（src/shared/icon-mark.ts）打成一个单文件，放进「做应用」技能的样板里
 * （resources/skills/app-builder/template/vendor/app-icon.mjs）：Pal 做的应用在沙箱里跑、引不到 App 里的代码，
 * 所以画图标的那个函数随样板带着。生成物，提交进仓库；改了图形目录或色值就重跑：
 *
 *   node scripts/build-app-icon.mjs            # 更新样板里那份
 *   node scripts/build-app-icon.mjs --sheet    # 顺手出一张图样（tests/artifacts/ux-audit/icon-mark/sheet.html），看每个图形画得对不对
 *
 * 单测 icon-mark 锁着「样板里那份和源码打出来的一样」，忘了重跑会红。
 */
import { build } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(new URL('..', import.meta.url).pathname)
export const APP_ICON_OUT = join(ROOT, 'resources', 'skills', 'app-builder', 'template', 'vendor', 'app-icon.mjs')

export async function buildAppIcon() {
  const result = await build({
    entryPoints: [join(ROOT, 'src', 'shared', 'icon-mark.ts')],
    bundle: true, write: false, platform: 'node', format: 'esm', target: 'node20', legalComments: 'none', logLevel: 'warning',
    banner: { js: '/* 生成物，别手改：scripts/build-app-icon.mjs 打自 src/shared/icon-mark.ts。用法：appIcon({ hue, glyph }) 或 appIcon({ hue, draw }) */' }
  })
  return result.outputFiles[0].text
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = await buildAppIcon()
  writeFileSync(APP_ICON_OUT, text)
  console.log(`已更新 ${APP_ICON_OUT}（${text.length} 字节）`)
  if (process.argv.includes('--sheet')) {
    const { ICON_GLYPH_IDS, ICON_HUES, iconMarkDataUri } = await import(pathToFileURL(APP_ICON_OUT).href)
    // 当图片画（和界面里一样）：内联的话每个图标自带的 <style> 会互相盖掉
    const img = (spec, size) => `<img src="${iconMarkDataUri(spec)}" width="${size}" height="${size}" alt="">`
    const hueOf = (index) => ICON_HUES[index % ICON_HUES.length]
    const cells = ICON_GLYPH_IDS.map((glyph, index) => `<figure>${img({ hue: hueOf(index), glyph }, 56)}<figcaption>${glyph}</figcaption></figure>`).join('')
    const row = ICON_GLYPH_IDS.map((glyph, index) => img({ hue: hueOf(index + 3), glyph }, 28)).join('')
      + img({ hue: 'rose', letter: 'W' }, 28) + img({ hue: 'blue', letter: '钉' }, 28) + img({ hue: 'ink', letter: 'K' }, 28)
    const dir = join(ROOT, 'tests', 'artifacts', 'ux-audit', 'icon-mark')
    mkdirSync(dir, { recursive: true })
    // 页面跟着系统深浅色走（截图时切一下就是两版）
    writeFileSync(join(dir, 'sheet.html'), `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>图标图样</title><style>
body{margin:24px;font:12px/1.4 -apple-system,sans-serif;color:#555;background:#fafafa}
@media (prefers-color-scheme:dark){body{background:#1f262b;color:#aab}}
main{display:grid;grid-template-columns:repeat(10,96px);gap:20px 12px}
figure{margin:0;text-align:center}figure img{display:block;margin:0 auto 6px}
.small{display:flex;flex-wrap:wrap;gap:16px;margin-top:28px}
</style><main>${cells}</main><div class="small">${row}</div>`)
    console.log(`图样：${join(dir, 'sheet.html')}`)
  }
}
