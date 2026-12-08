import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { realModelConfig } from './live-helpers'
import { callCost, ratesFor } from './bench-cost'

/**
 * 团队评测 · 评分表判分（裁判模型比被测模型高一档，默认 gpt-6.1-sol）。
 * 裁判看到的是**证据**：文件清单、文本文件原文、页面截图（scripts/bench/check-launch-kit.mjs 截的）、
 * PPT 转成的 PDF、硬指标检查结果。它不知道这份产物是单 AI 做的还是团队做的（盲评）。
 * 每条评分项给 0 / 0.5 / 1 和一句理由；得分 = Σ 分值×达成度 / Σ 分值。
 *
 *   OPENPIPAL_BENCH_JUDGE=1 [BENCH_TASKS=launch-kit] [BENCH_TAGS=terra,sol] npx playwright test team-bench-judge --workers=1
 *
 * key 只在测试进程里用，不落日志。判分花费记进 ledger.json 的 judge 一栏。
 */
const LIVE = !!process.env.OPENPIPAL_BENCH_JUDGE
const ROOT = 'tests/artifacts/team-bench'
const JUDGE_PRESET = process.env.BENCH_JUDGE_PRESET?.trim() || 'gpt-6.1-sol'
const TEXT_EXT = /\.(md|html?|css|js|mjs|cjs|json|txt|svg)$/i
const TEXT_BUDGET = 28_000

interface RubricItem { criterion: string; score: number; required?: boolean }
interface BenchTask { id: string; prompt: string; judge: { kind: string; rubric?: RubricItem[] } }
interface Verdict { index: number; met: number; reason: string }

const pick = (name: string): string[] | null => process.env[name]?.split(',').map(s => s.trim()).filter(Boolean) || null
const tasksPath = join(ROOT, 'tasks.json')
const tasks: BenchTask[] = (existsSync(tasksPath) ? JSON.parse(readFileSync(tasksPath, 'utf8')) as BenchTask[] : [])
  .filter(task => task.judge.kind === 'rubric' && (!pick('BENCH_TASKS') || pick('BENCH_TASKS')!.includes(task.id)))
const tags = pick('BENCH_TAGS') || (existsSync(ROOT) ? readdirSync(ROOT).filter(name => existsSync(join(ROOT, name)) && statSync(join(ROOT, name)).isDirectory() && name !== 'userview') : [])

function walk(dir: string, root = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') return []
    const full = join(dir, entry.name)
    return entry.isDirectory() ? walk(full, root) : [relative(root, full)]
  })
}

/** PPT 转 PDF 给裁判看版面；本机没有 LibreOffice 就只给文字 */
function pptxToPdf(file: string): Buffer | null {
  try {
    const out = mkdtempSync(join(tmpdir(), 'bench-deck-'))
    execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', out, file], { stdio: 'ignore', timeout: 120_000 })
    const pdf = readdirSync(out).find(name => name.endsWith('.pdf'))
    return pdf ? readFileSync(join(out, pdf)) : null
  } catch {
    return null
  }
}

test.describe('团队评测 · 评分表判分（真模型）', () => {
  test.skip(!LIVE, '调裁判模型花钱，默认不跑')
  test.setTimeout(15 * 60 * 1000)

  for (const task of tasks) {
    for (const tag of tags) {
      for (const config of ['solo', 'solo-check', 'team', 'team-nogate']) {
        const runDir = join(ROOT, tag, task.id, config)
        test(`${task.id} · ${tag} · ${config}`, async () => {
          const deliverable = join(runDir, 'deliverable')
          test.skip(!existsSync(deliverable), '这一格没有产物')
          test.skip(existsSync(join(runDir, 'judge.json')) && !process.env.BENCH_RERUN, '判过了（重判加 BENCH_RERUN=1）')

          process.env.OPENPIPAL_LIVE_PRESET = JUDGE_PRESET
          const judge = await realModelConfig() as { model?: string; baseUrl?: string; apiKey?: string } | null
          expect(judge?.apiKey, '没有裁判模型的预设').toBeTruthy()

          const files = walk(deliverable)
          const content: Array<Record<string, unknown>> = []
          const push = (text: string): void => { content.push({ type: 'input_text', text }) }
          const rubric = task.judge.rubric!
          push([
            '你是严格的验收评审。下面是一道任务的题面、交上来的成品（证据）和评分表。逐条判每个评分项的达成度：1=完全达成，0.5=部分达成，0=没达成或无证据。',
            '只根据证据判，不替成品脑补；证据里看不出来的按没达成算。每条给一句具体理由（指到文件或画面）。',
            '只输出 JSON：{"verdicts":[{"index":0,"met":1,"reason":"…"}, …]}，index 对应评分表序号，条数必须和评分表一样多。',
            '', '## 题面', task.prompt,
            '', '## 评分表', ...rubric.map((item, index) => `${index}. ${item.criterion}（${item.score} 分${item.required ? '，必达' : ''}）`),
            '', '## 证据：文件清单', ...files.map(rel => `- ${rel}（${statSync(join(deliverable, rel)).size} 字节）`)
          ].join('\n'))

          let budget = TEXT_BUDGET * 4
          for (const rel of files.filter(name => TEXT_EXT.test(name)).sort((a, b) => Number(b.endsWith('.md')) - Number(a.endsWith('.md')))) {
            const text = readFileSync(join(deliverable, rel), 'utf8')
            const part = text.slice(0, Math.min(TEXT_BUDGET, budget))
            if (!part) continue
            budget -= part.length
            push(`## 证据：${rel}${part.length < text.length ? `（共 ${text.length} 字，截前 ${part.length} 字）` : ''}\n\`\`\`\n${part}\n\`\`\``)
          }
          const checkFile = join(runDir, 'check.json')
          if (existsSync(checkFile)) push(`## 证据：真浏览器硬指标检查（离线打开、报错、窄屏溢出、PPT 页数）\n${readFileSync(checkFile, 'utf8')}`)
          for (const shot of readdirSync(runDir).filter(name => /^check-.*\.png$/.test(name)).sort()) {
            push(`## 证据：截图 ${shot}`)
            content.push({ type: 'input_image', image_url: `data:image/png;base64,${readFileSync(join(runDir, shot)).toString('base64')}` })
          }
          for (const rel of files.filter(name => name.endsWith('.pptx'))) {
            const pdf = pptxToPdf(join(deliverable, rel))
            if (pdf) {
              push(`## 证据：${rel} 转成的 PDF（看版面）`)
              content.push({ type: 'input_file', filename: 'deck.pdf', file_data: `data:application/pdf;base64,${pdf.toString('base64')}` })
            } else push(`## 证据：${rel} 没能转成 PDF，版面无从判断`)
          }

          const response = await fetch(`${String(judge!.baseUrl).replace(/\/$/, '')}/responses`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${judge!.apiKey}` },
            body: JSON.stringify({ model: judge!.model, input: [{ role: 'user', content }], reasoning: { effort: 'medium' }, text: { format: { type: 'json_object' } } })
          })
          const body = await response.json() as { output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>; usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } }; error?: { message?: string } }
          expect(response.ok, `裁判接口报错：${body.error?.message || response.status}`).toBe(true)
          const text = (body.output || []).flatMap(item => item.content || []).filter(part => part.type === 'output_text').map(part => part.text || '').join('')
          const verdicts = (JSON.parse(text) as { verdicts: Verdict[] }).verdicts
          expect(verdicts.length, '裁判给的条数和评分表对不上').toBe(rubric.length)

          const total = rubric.reduce((sum, item) => sum + item.score, 0)
          const earned = rubric.reduce((sum, item, index) => sum + item.score * Math.max(0, Math.min(1, Number(verdicts.find(v => v.index === index)?.met) || 0)), 0)
          const cached = body.usage?.input_tokens_details?.cached_tokens || 0
          const cost = callCost(ratesFor(String(judge!.model)), { input: (body.usage?.input_tokens || 0) - cached, output: body.usage?.output_tokens || 0, cacheRead: cached, cacheWrite: 0 })
          const result = {
            task: task.id, tag, config, judge: judge!.model, score: Math.round(earned / total * 1000) / 10, earned, total,
            requiredFailed: rubric.flatMap((item, index) => item.required && (Number(verdicts.find(v => v.index === index)?.met) || 0) < 1 ? [item.criterion] : []),
            items: rubric.map((item, index) => ({ ...item, ...(verdicts.find(v => v.index === index) || { met: 0, reason: '裁判没给' }) })),
            cost
          }
          writeFileSync(join(runDir, 'judge.json'), JSON.stringify(result, null, 2), 'utf8')

          const ledgerPath = join(ROOT, 'ledger.json')
          const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) as { judge?: number } : {}
          ledger.judge = (ledger.judge || 0) + cost
          writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), 'utf8')
          console.log(`[判分] ${task.id} ${tag}/${config}: ${result.score} 分（$${cost.toFixed(3)}）${result.requiredFailed.length ? ` 必达项未过：${result.requiredFailed.join('；')}` : ''}`)
        })
      }
    }
  }
})
