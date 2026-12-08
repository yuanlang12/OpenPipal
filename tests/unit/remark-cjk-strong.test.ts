import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { remarkCjkStrong } from '../../src/renderer/src/components/shared/remarkCjkStrong'

const html = (source: string): string => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkCjkStrong] }, source))

describe('中文标点旁边的加粗', () => {
  it('结尾星号前是中文标点、后面紧跟文字：补成加粗（团队汇报实录）', () => {
    expect(html('**验收说明：**谜题逻辑和代码检查已通过')).toBe('<p><strong>验收说明：</strong>谜题逻辑和代码检查已通过</p>')
  })

  it('加粗里包着自动识别的链接', () => {
    const out = html('然后打开 **http://127.0.0.1:4173/**。使用 WASD 移动')
    expect(out).toContain('<strong><a href="http://127.0.0.1:4173/">http://127.0.0.1:4173/</a></strong>。使用')
    expect(out).not.toContain('**')
  })

  it('裸网址后面紧跟中文标点：链接到标点为止；手写链接和网址里的汉字不动', () => {
    expect(html('打开 http://localhost:3000/play。然后开始')).toBe('<p>打开 <a href="http://localhost:3000/play">http://localhost:3000/play</a>。然后开始</p>')
    expect(html('[说明。](http://a.cn/x)')).toBe('<p><a href="http://a.cn/x">说明。</a></p>')
    expect(html('见 https://zh.wikipedia.org/wiki/梵高 词条')).toContain('>https://zh.wikipedia.org/wiki/梵高</a> 词条')
  })

  it('本来就能认的加粗不受影响；行内代码和代码块里的星号不动', () => {
    expect(html('这是 **重点** 内容')).toBe('<p>这是 <strong>重点</strong> 内容</p>')
    expect(html('`a ** b ** c`')).toContain('<code>a ** b ** c</code>')
    expect(html('```\n**不是加粗：**文字\n```')).toContain('**不是加粗：**文字')
  })

  it('落单的、两边是空白的星号原样留着', () => {
    expect(html('只有开头 **没有结尾')).toBe('<p>只有开头 **没有结尾</p>')
    expect(html('2 ** 3 等于 8，3 ** 2 等于 9')).toBe('<p>2 ** 3 等于 8，3 ** 2 等于 9</p>')
  })
})
