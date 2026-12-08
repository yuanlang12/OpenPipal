import { describe, expect, it } from 'vitest'
import { isDeliverableFile, pickTurnOutputs } from '../../src/shared/turn-outputs'
import { conversationOutputs, outputFilesFromMessages, turnFileWindow } from '../../src/renderer/src/chat/turnOutputs'
import type { ChatMessage } from '../../src/renderer/src/types'

const f = (rel: string, extra: Record<string, unknown> = {}) => ({ rel, path: `/t/shared/${rel}`, size: 100, mtime: 1, ...extra })
const names = (list: Array<{ name: string }>) => list.map(item => item.name)

describe('轮尾成果：哪些文件算成果', () => {
  it('网页项目只摆入口那一个，名字用网页标题，零件收进其他文件', () => {
    // 2026-11-13 评测实录的目录形状：共享文件夹里一份完成标准 + deliverable/ 下一个小游戏
    const picked = pickTurnOutputs([
      f('ACCEPTANCE.md'), f('deliverable/ACCEPTANCE.md'), f('deliverable/DESIGN.md'), f('deliverable/QA.md'), f('deliverable/README.md'),
      f('deliverable/game.js'), f('deliverable/index.html', { title: '梵高的小镇' }),
      f('deliverable/vendor/three.min.js'), f('deliverable/vendor/THREE-LICENSE.txt'), f('deliverable/assets/sky.png')
    ])
    expect(picked.deliverables).toHaveLength(1)
    expect(picked.deliverables[0]).toMatchObject({ kind: 'web', name: '梵高的小镇', parts: 8 })
    expect(picked.deliverables[0].file.rel).toBe('deliverable/index.html')
    expect(picked.others).toHaveLength(9)
  })

  it('网页没有标题就用文件夹名；项目外的压缩包另算一个成果', () => {
    const picked = pickTurnOutputs([f('van-gogh-town/index.html'), f('van-gogh-town/src/main.js'), f('van-gogh-town/package.json'), f('van-gogh-town-prototype.zip')])
    expect(names(picked.deliverables)).toEqual(['van-gogh-town', 'van-gogh-town-prototype.zip'])
    expect(picked.deliverables.map(item => item.kind)).toEqual(['web', 'archive'])
    expect(picked.others.map(file => file.rel)).toEqual(['van-gogh-town/package.json', 'van-gogh-town/src/main.js'])
  })

  it('回复里用链接指到的文件排最前，哪怕它在项目文件夹里', () => {
    const reply = '已完成。[下载源码](computer:///t/shared/game/%E6%BA%90%E7%A0%81.zip)，说明见 `README.md`。'
    const picked = pickTurnOutputs([f('game/index.html'), f('game/源码.zip'), f('game/README.md')], reply)
    expect(names(picked.deliverables)).toEqual(['源码.zip', 'game'])
    // 只是在正文里提到名字（没给链接）的说明文件不算成果
    expect(picked.others.map(file => file.rel)).toEqual(['game/README.md'])
  })

  it('演示 / 文档 / 表格 / PDF / 图片是成果；完成标准、做法说明、验收记录不是', () => {
    const picked = pickTurnOutputs([f('汇报.pptx'), f('方案.docx'), f('数据.xlsx'), f('海报.png'), f('ACCEPTANCE.md'), f('DESIGN.md'), f('QA.md'), f('笔记.md')])
    expect(picked.deliverables.map(item => item.kind).sort()).toEqual(['doc', 'image', 'sheet', 'slides'])
    expect(picked.others.map(file => file.rel)).toEqual(['ACCEPTANCE.md', 'DESIGN.md', 'QA.md', '笔记.md'])
  })

  it('只交了一份文字报告的一轮：报告就是成果', () => {
    const picked = pickTurnOutputs([f('调研报告.md'), f('ACCEPTANCE.md')])
    expect(names(picked.deliverables)).toEqual(['调研报告.md'])
    expect(picked.deliverables[0].kind).toBe('text')
    expect(picked.others.map(file => file.rel)).toEqual(['ACCEPTANCE.md'])
  })

  it('只有源码和清单的一轮没有成果', () => {
    const picked = pickTurnOutputs([f('src/a.ts'), f('package.json'), f('README.md')])
    expect(picked.deliverables).toEqual([])
    expect(picked.others).toHaveLength(3)
  })

  it('验收卡关和成果卡对"成品"用同一份类型表和过程文件名单', () => {
    expect(['a.html', 'b.pptx', 'c.pdf', 'd.zip', 'e.mp4', 'f.png'].every(isDeliverableFile)).toBe(true)
    expect(['notes.md', 'main.js', 'package.json', 'qa-start.png', 'deliverable/DESIGN.html'].some(isDeliverableFile)).toBe(false)
    // 卡上也不把它们当成果
    const picked = pickTurnOutputs([f('qa-start.png'), f('DESIGN.html'), f('海报.png')])
    expect(names(picked.deliverables)).toEqual(['海报.png'])
  })
})

describe('轮尾成果：普通对话从记录里认文件', () => {
  const tool = (toolName: string, toolArgs: unknown, extra: Partial<ChatMessage> = {}): ChatMessage =>
    ({ id: `${toolName}-${Math.random()}`, role: 'tool', content: '', timestamp: 5, toolName, toolArgs: JSON.stringify(toolArgs), ...extra }) as ChatMessage

  it('认生成 / 导出 / 写下的文件；失败的、相对路径的、已经有成品卡的不认', () => {
    const files = outputFilesFromMessages([
      tool('generate_document', { filePath: '/out/方案.docx', fileSize: 2048, title: '方案' }),
      tool('export_artifact', { filePath: '/out/课件.pptx' }),
      tool('write', { path: '/work/site/index.html' }),
      tool('write', { path: 'relative/notes.md' }),
      tool('write', { path: '/work/broken.html' }, { toolIsError: true }),
      tool('generate_document', { filePath: '/out/已有预览.md' }, { artifactRef: { id: 'a1' } as ChatMessage['artifactRef'] }),
      tool('read', { path: '/work/site/input.pdf' })
    ])
    expect(files.map(file => file.path)).toEqual(['/out/方案.docx', '/out/课件.pptx', '/work/site/index.html'])
    expect(files[0]).toMatchObject({ size: 2048, title: '方案' })
  })

  it('导出的视频沿用那一页的标题时去掉 .dc.html：成果卡里不出现「xx.dc.html · 视频」', () => {
    const files = outputFilesFromMessages([tool('export_artifact', { filePath: '/out/片头.mp4', title: '片头.dc.html' })])
    expect(files[0]).toMatchObject({ path: '/out/片头.mp4', title: '片头' })
  })

  it('给了工作目录：相对路径写下的文件接到工作目录后面；往上跳出工作目录的仍然不认', () => {
    const files = outputFilesFromMessages([
      tool('write', { path: 'weekly-report.md' }),
      tool('write', { path: './site/index.html' }),
      tool('edit', { path: '../outside.md' }),
      tool('write', { path: '~/notes.md' }),
      tool('write', { path: '/abs/keep.pdf' })
    ], '/Users/me/project/')
    expect(files.map(file => file.path)).toEqual([
      '/Users/me/project/weekly-report.md',
      '/Users/me/project/site/index.html',
      '/abs/keep.pdf'
    ])
  })

  it('edit 改过的、交接卡里成员 write / edit 写下的也认；成员失败的那次不认', () => {
    const member = {
      palId: 'pal-1',
      messages: [
        { role: 'user', content: '做个小游戏', timestamp: 10 },
        { role: 'assistant', timestamp: 11, content: [
          { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: '/t/shared/game/index.html', content: '<html>' } },
          { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: '/t/shared/game/main.js' } },
          { type: 'toolCall', id: 'c3', name: 'write', arguments: { path: '/t/shared/game/broken.png' } },
          { type: 'toolCall', id: 'c4', name: 'bash', arguments: { command: 'ls' } }
        ] },
        { role: 'toolResult', toolCallId: 'c1', isError: false, timestamp: 12 },
        { role: 'toolResult', toolCallId: 'c2', isError: false, timestamp: 13 },
        { role: 'toolResult', toolCallId: 'c3', isError: true, timestamp: 14 }
      ]
    }
    const files = outputFilesFromMessages([
      tool('edit', { path: '/t/shared/README.md' }),
      // 交接本身被停（报错）也看成员自己那次调用成没成
      tool('subagent', member, { toolIsError: true })
    ])
    expect(files.map(file => file.path)).toEqual(['/t/shared/README.md', '/t/shared/game/index.html', '/t/shared/game/main.js'])
  })

  it('这一轮动文件的时间窗：起点是主人发话，终点是这一轮自己的最后一条消息（含交接卡里成员的），两头各留 2 秒', () => {
    const handoff = tool('subagent', { messages: [{ role: 'assistant', content: 'done', timestamp: 90_000 }] }, { timestamp: 20_000 })
    const reply = { id: 'r', role: 'assistant', content: '好了', timestamp: 60_000 } as ChatMessage
    expect(turnFileWindow(10_000, [handoff, reply])).toEqual({ since: 8_000, until: 92_000 })
    expect(turnFileWindow(10_000, [reply])).toEqual({ since: 8_000, until: 62_000 })
  })
})

describe('侧边面板「成果」页：整条对话合起来', () => {
  const tool = (id: string, toolName: string, extra: Partial<ChatMessage>): ChatMessage =>
    ({ id, role: 'tool', content: '', toolName, toolArgs: '{}', timestamp: 1, ...extra }) as ChatMessage

  it('同一件预览改过几次只算一件（用最后的标题），新做的在前；报错的不算；文件走和成果卡同一套规则', () => {
    const messages: ChatMessage[] = [
      tool('a1', 'create_artifact', { artifactRef: { id: 'page', type: 'html', title: '初稿' } }),
      tool('a2', 'create_artifact', { artifactRef: { id: 'deck', type: 'html', title: '幻灯片' } }),
      tool('a3', 'create_artifact', { artifactRef: { id: 'page', type: 'html', title: '定稿' } }),
      tool('a4', 'create_artifact', { artifactRef: { id: 'broken', type: 'html', title: '没做成' }, toolIsError: true }),
      tool('d1', 'export_artifact', { toolArgs: JSON.stringify({ filePath: '/w/成绩分析.pdf' }) }),
      tool('w1', 'write', { toolArgs: JSON.stringify({ path: 'README.md' }) }),
      { id: 'r1', role: 'assistant', content: '做好了', timestamp: 2 } as ChatMessage
    ]
    const collected = conversationOutputs(messages, '/w')
    expect(collected.previews.map(p => p.title)).toEqual(['定稿', '幻灯片'])
    const picked = pickTurnOutputs(collected.files, collected.replyText)
    expect(names(picked.deliverables)).toEqual(['成绩分析.pdf'])
    expect(picked.others.map(file => file.rel)).toEqual(['/w/README.md'])
  })
})

describe('Pal 做的应用：一个包只算一件成果', () => {
  it('应用包里的文件不再各自算成果（界面那个 html 不是一个「网页」），包外面的照常', async () => {
    const { withoutAppParts } = await import('../../src/shared/turn-outputs')
    const files = [
      { rel: '/w/ledger/server.mjs', path: '/w/ledger/server.mjs' },
      { rel: '/w/ledger/ui.html', path: '/w/ledger/ui.html' },
      { rel: '/w/ledger/agents/helper.md', path: '/w/ledger/agents/helper.md' },
      // 名字只是以包名开头的另一个文件夹，不算这个包的
      { rel: '/w/ledger-notes/说明.md', path: '/w/ledger-notes/说明.md' },
      { rel: '/w/周报.docx', path: '/w/周报.docx' }
    ]
    const rest = withoutAppParts(files, [{ dir: '/w/ledger' }])
    expect(rest.map(file => file.rel)).toEqual(['/w/ledger-notes/说明.md', '/w/周报.docx'])
    // 没摘掉的话 ui.html 会被当成一个网页成果
    expect(pickTurnOutputs(files).deliverables.some(item => item.kind === 'web')).toBe(true)
    expect(pickTurnOutputs(rest).deliverables.map(item => item.kind)).toEqual(['doc'])
    // Windows 的路径分隔符
    expect(withoutAppParts([{ path: 'C:\\w\\ledger\\ui.html' }, { path: 'C:\\w\\a.md' }], [{ dir: 'C:\\w\\ledger' }])).toEqual([{ path: 'C:\\w\\a.md' }])
    expect(withoutAppParts(files, [])).toBe(files)
  })
})
