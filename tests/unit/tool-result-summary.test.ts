import { describe, expect, it } from 'vitest'
import { createRendererI18n } from '../../src/renderer/src/i18n'
import { formatToolResultForDisplay, summarizeToolResult } from '../../src/renderer/src/chat/toolResultDisplay'

const zh = await createRendererI18n('zh-CN')

describe('过程清单里一步收着时的行尾预览：只留主人看得懂的那一句', () => {
  // 2026-12-01 起项目里没有成员：manage_team 不再建成员，「X 已加入团队」那一句跟着删了，它的结果走下面"其余工具"那条路
  it('打开试用：说人话；任务清单：只说进度', () => {
    expect(summarizeToolResult('render_artifact', '渲染干净：无 console 错误、无未解析空穴。\n\n🖱 操作记录…', zh.t)).toBe('没发现问题')
    expect(summarizeToolResult('render_artifact', '渲染发现 2 个问题（修完再交）：\n- x', zh.t)).toBe('发现 2 个问题')
    expect(summarizeToolResult('update_todos', '任务清单已更新（1/3 完成）：\n☑ 定标准\n◐ 实现', zh.t)).toBe('1/3 完成')
  })

  it('翻目录 / 找文件 / 查内容：只说翻到了多少，不摆英文原文和路径（2026-11-18 真机截图：行尾是「(empty directory)」）', () => {
    expect(summarizeToolResult('ls', '(empty directory)', zh.t)).toBe('空文件夹')
    expect(summarizeToolResult('ls', 'scores/\nreport/\nREADME.md', zh.t)).toBe('3 项')
    expect(summarizeToolResult('find', 'No files found matching pattern', zh.t)).toBe('没找到')
    expect(summarizeToolResult('find', 'a.md\nb/c.md\n[2 more results. Use limit=1002 for more]', zh.t)).toBe('2 项')
    expect(summarizeToolResult('grep', 'No matches found', zh.t)).toBe('没找到')
    expect(summarizeToolResult('grep', 'scores/9月.csv:2: 张一诺,78,82,75\nscores/10月.csv:2: 张一诺,80,80,77', zh.t)).toBe('2 处')
    // 点开后仍是完整原文
    expect(formatToolResultForDisplay('ls', '(empty directory)', zh.t)).toBe('(empty directory)')
  })

  it('其余工具：只取第一句，去掉括号里的内部 id 和裸露的长 id', () => {
    expect(summarizeToolResult('manage_team', '项目已改名（id: 3e2e55c1-aaaa-bbbb-cccc-1234567890ab）\n第二行', zh.t)).toBe('项目已改名')
    // 点开后看到的仍是完整原文
    expect(formatToolResultForDisplay('manage_team', '项目已改名为「读书会」', zh.t)).toBe('项目已改名为「读书会」')
    expect(summarizeToolResult('conversations', '已发给 9f1c2d3e-4444-5555-6666-777788889999', zh.t)).toBe('已发给')
    expect(summarizeToolResult('web_search', '找到 3 条结果：', zh.t)).toBe('找到 3 条结果')
  })
})
