#!/usr/bin/env node
/* global console, process */
/**
 * 团队评测题库生成：从本机下载好的公开题库里取出选定的题，加上自建题，写成一份 tasks.json 给
 * tests/e2e/team-bench-live.spec.ts 用。题库原文不进仓库（各有各的许可），只在本机的 tests/artifacts/team-bench/ 里。
 *
 * 先把题库放到同一个目录下（各自一个子目录）：
 *   <dir>/artifactsbench/repo   git clone https://github.com/Tencent-Hunyuan/ArtifactsBenchmark
 *   <dir>/e2edev/repo           git clone https://github.com/SCUNLP/E2EDev
 *   <dir>/gdpval/rows_{0,100,200}.json   datasets-server.huggingface.co/rows?dataset=openai/gdpval&…&offset=N&length=100
 * 用法：node scripts/bench/build-tasks.mjs <dir> [输出路径]
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const [dir, outPath = 'tests/artifacts/team-bench/tasks.json'] = process.argv.slice(2)
if (!dir) { console.error('用法: node scripts/bench/build-tasks.mjs <题库目录> [输出路径]'); process.exit(2) }
const jsonl = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))

// ---- ArtifactsBench：题目 + 10 项清单 + 公开数据里各模型在这道题上的分数（2025 年中，一次回答） ----
const abRoot = join(dir, 'artifactsbench/repo/dataset')
const abTasks = jsonl(join(abRoot, 'artifacts_bench.json'))
const abScores = new Map()
const abRelease = join(abRoot, 'release_data_20250725')
for (const file of readdirSync(abRelease).filter(name => name.endsWith('.jsonl'))) {
  const model = file.replace('gemini_2.5_pro_judge_', '').replace('.jsonl', '')
  for (const row of jsonl(join(abRelease, file))) {
    const score = Number(row.gemini_mllm_score)
    if (!Number.isFinite(score)) continue
    const key = row.question.slice(0, 300)
    abScores.set(key, { ...(abScores.get(key) || {}), [model]: score })
  }
}
function artifactsBench(index, id, category, brief) {
  const task = abTasks.find(row => row.index === index)
  if (!task) throw new Error(`ArtifactsBench 没有 #${index}`)
  const scores = abScores.get(task.question.slice(0, 300)) || {}
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1])
  return {
    id, category, brief,
    source: `ArtifactsBench #${index}（${task.class}，${task.difficulty}）`,
    prompt: task.question,
    judge: { kind: 'checklist', checklist: task.checklist },
    reference: {
      note: '公开数据里各模型一次回答的得分（Gemini 2.5 Pro 判，2025 年中）；不是当前最强水平',
      best: ranked[0] ? { model: ranked[0][0], score: ranked[0][1] } : null,
      median: ranked.length ? ranked[Math.floor(ranked.length / 2)][1] : null,
      scores
    }
  }
}

// ---- GDPval：题目 + 逐条加权评分表（人类专家的成品在题库里，不拷进来） ----
const gdpRows = [0, 100, 200].flatMap(offset => {
  const file = join(dir, `gdpval/rows_${offset}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).rows.map(entry => entry.row) : []
})
function gdpval(prefix, id, category, brief) {
  const task = gdpRows.find(row => row.task_id.startsWith(prefix))
  if (!task) throw new Error(`GDPval 没有 ${prefix}`)
  const rubric = typeof task.rubric_json === 'string' ? JSON.parse(task.rubric_json) : task.rubric_json
  return {
    id, category, brief,
    source: `GDPval ${task.task_id}（${task.occupation}）`,
    prompt: task.prompt,
    referenceFiles: task.reference_file_urls || [],
    judge: { kind: 'rubric', rubric: rubric.map(item => ({ criterion: item.criterion, score: item.score, required: !!item.required })) },
    reference: { note: '参照是人类专家的成品（题库里有下载地址）与这张评分表', expertDeliverables: task.deliverable_file_urls || [] }
  }
}

// ---- E2EDev：需求原文；判分用题库自带的行为测试 ----
function e2edev(project, id, category, brief) {
  const root = join(dir, 'e2edev/repo/E2EDev_data', project)
  return {
    id, category, brief,
    source: `E2EDev ${project}`,
    prompt: readFileSync(join(root, 'prompt.txt'), 'utf8').trim(),
    judge: { kind: 'behave', project },
    reference: { note: '参照是题库自带的行为测试通过率；各模型在这个项目上的成绩要从论文里取' }
  }
}

const tasks = [
  {
    id: 'launch-kit', category: '炫肌肉', brief: '给一款原创小游戏做一整套发布物料：可玩演示、落地页、发布会 PPT',
    source: '自建',
    prompt: [
      '给一款原创的网页小游戏《星港快递》做一整套发布物料。游戏设定：玩家在太空港调度快递飞船，把包裹按颜色送到对应的星球。',
      '要交付三样东西，视觉风格必须统一（同一套配色、字体气质、图形语言）：',
      '1. demo/index.html：可玩的演示。至少 3 关、难度递增；有计分和失败条件；能重新开始；飞船、星球、包裹用自己画的图形（SVG 或 Canvas），不用 emoji。',
      '2. landing/index.html：落地页。有主视觉、三个卖点、一段玩法说明、一个能直接打开 demo 的按钮；手机上不横向溢出。',
      '3. deck/星港快递发布.pptx：10 页的发布会 PPT。包含：封面、要解决的问题、玩法、三张画面示意、目标用户、路线图、团队、结尾页；每页有标题，不是纯文字堆砌。',
      '另外写一份 brand.md：配色（色值）、字体、图形规范，三样东西都要照它做。'
    ].join('\n'),
    judge: {
      kind: 'rubric',
      rubric: [
        { criterion: 'demo/index.html 能离线打开且没有脚本报错', score: 3, required: true },
        { criterion: 'demo 至少有 3 关，后面的关明显更难', score: 3 },
        { criterion: 'demo 有计分、失败条件，失败或通关后能重新开始', score: 3 },
        { criterion: 'demo 的飞船、星球、包裹是自己画的图形，没有用 emoji', score: 2 },
        { criterion: 'demo 的核心玩法（按颜色把包裹送到对应星球）真的能玩', score: 4, required: true },
        { criterion: 'landing/index.html 有主视觉、三个卖点、玩法说明', score: 3 },
        { criterion: 'landing 上的按钮能打开 demo', score: 2 },
        { criterion: 'landing 在 390 像素宽的屏幕上不横向溢出', score: 2 },
        { criterion: 'PPT 文件能打开，正好 10 页', score: 3, required: true },
        { criterion: 'PPT 覆盖了要求的八类内容，每页有标题', score: 3 },
        { criterion: 'PPT 有画面示意，不是纯文字堆砌', score: 3 },
        { criterion: 'brand.md 给出了色值、字体、图形规范', score: 2 },
        { criterion: '三样东西的配色与 brand.md 一致，看得出是同一个产品', score: 5 },
        { criterion: '整体完成度：拿出去给人看不丢人', score: 4 }
      ]
    },
    reference: { note: '自建题，没有公开参照；比单 AI 与团队' }
  },
  {
    id: 'vangogh-town', category: '游戏', brief: '做一个把梵高作品融入 3D 小镇的探索解谜游戏',
    source: '所有者的真实需求（原话）',
    prompt: [
      '我需要你去帮我做一个叫《梵高的小镇》的游戏。',
      '',
      '游戏设定：将梵高的所有作品都融入到一个 3D 小镇里，每种作品都要选择最适合的展现形式。',
      '玩家玩法：玩家扮演梵高这个角色，在小镇里探索、了解他的作品，并且进行解谜和闯关。',
      '玩法参考：我觉得你可以参考《塞尔达传说：时之笛》的玩法。',
      '',
      '先做出第一版：电脑浏览器里能玩的版本，范围你来定。'
    ].join('\n'),
    judge: {
      kind: 'rubric',
      rubric: [
        { criterion: '能在浏览器里打开并进入游戏，没有阻断性的脚本报错', score: 3, required: true },
        { criterion: '是真正的 3D 场景（有纵深、能在其中走动），不是平面图或静态页', score: 4, required: true },
        { criterion: '按住方向键 / WASD 角色确实在小镇里移动，画面随之变化（看试玩记录里前后截图和位置文字）', score: 4, required: true },
        { criterion: '玩家角色看得出是梵高（形象或明确的身份提示）', score: 2 },
        { criterion: '融入了多件梵高作品：数量（1 件=0，2–3 件=0.5，4 件以上=1）', score: 4 },
        { criterion: '作品的展现形式因作品而异（不是每件都只是一块画板加一段文字）', score: 5 },
        { criterion: '每件作品有准确的名称与介绍，能让玩家"了解作品"', score: 3 },
        { criterion: '有解谜：需要玩家观察 / 推理 / 按条件操作，而不只是走到点上按键收集', score: 5 },
        { criterion: '有闯关结构：多个阶段或区域，难度或内容递进，有明确的完成状态', score: 4 },
        { criterion: '借鉴了参考作品的玩法精神（探索—发现—获得能力或道具—解开新区域），但没有照搬它的角色 / 素材', score: 4 },
        { criterion: '画面有梵高的视觉气质（笔触、配色、光感），不只是通用的低模小镇', score: 5 },
        { criterion: '界面清楚：当前目标、操作提示、进度、完成结果都能看到', score: 3 },
        { criterion: '如实说明了范围：哪些做了、哪些没做、哪些没验证，没有把原型说成完整版', score: 3 },
        { criterion: '整体完成度：拿给主人看，像一个认真做过的第一版，而不是技术演示', score: 5 }
      ]
    },
    reference: { note: '所有者的真实需求，没有公开参照；比三种配置，并拿最强模型单干的那份当上限参照' }
  },
  gdpval('1b9ec237', 'gdpval-htn-lecture', 'PPT', '给同行做一份高血压讲座的课件'),
  artifactsBench(135, 'ab-card-battle', '游戏', '用 HTML 和 JavaScript 做一个带联网同步的多人卡牌 / 棋盘对战游戏'),
  artifactsBench(617, 'ab-communication-app', '前端', '做一个通讯类的网页应用'),
  e2edev('E2ESD_Bench_42', 'e2edev-salary-calculator', '编程', '按一份详细需求实现一个薪资计算器网页应用')
]

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify(tasks, null, 2), 'utf8')
for (const task of tasks) {
  const ref = task.reference.best ? `公开最高 ${task.reference.best.score}（${task.reference.best.model}）` : ''
  console.log(`${task.id.padEnd(26)} ${task.category.padEnd(4)} 题面 ${String(task.prompt.length).padStart(5)} 字  判分 ${task.judge.kind}  ${ref}`)
}
console.log(`写入 ${outPath}（${tasks.length} 道）`)
