/**
 * render_artifact 的「上手用一遍」：点 / 输入 / 按键 / 取值 / 刷新按顺序做，每步一行结果，某步失败不中断后面的。
 */
import { describe, expect, it } from 'vitest'
import { PAGE_ACTIONS_MAX, runPageActions, type PageAction, type PageActionTarget } from '../../src/main/page-actions'

function fakeTarget(elements: Record<string, { x: number; y: number; covered?: string } | { error: string }>) {
  const inputs: Array<Record<string, unknown>> = []
  const typed: string[] = []
  let reloads = 0
  const target: PageActionTarget = {
    async executeJavaScript(code) {
      // 定位：按代码里带的选择器回坐标；focus：按选择器回有没有；其余当 eval
      const selector = Object.keys(elements).find(key => code.includes(JSON.stringify(key)))
      if (code.includes('getBoundingClientRect')) return selector ? elements[selector] : { error: '找不到元素' }
      if (code.includes('el.focus()')) return !!selector && !('error' in elements[selector])
      if (code.includes('boom')) throw new Error('ReferenceError: boom is not defined')
      return '42'
    },
    sendInputEvent(event) { inputs.push(event) },
    async insertText(text) { typed.push(text) },
    reload() { reloads++ },
    once(_event, listener) { setTimeout(listener, 0); return undefined }
  }
  return { target, inputs, typed, reloads: () => reloads }
}

describe('runPageActions', () => {
  it('点击走真输入事件，按元素中心点；被别的元素盖住会说出来', async () => {
    const { target, inputs } = fakeTarget({ '#start': { x: 100, y: 50 }, '#buy': { x: 10, y: 10, covered: 'div#mask' } })
    const lines = await runPageActions(target, [{ do: 'click', selector: '#start' }, { do: 'click', selector: '#buy' }])
    expect(inputs.filter(e => e.type === 'mouseDown')).toEqual([
      { type: 'mouseDown', x: 100, y: 50, button: 'left', clickCount: 1 },
      { type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 }
    ])
    expect(lines[0]).toBe('1. click #start ✓')
    expect(lines[1]).toContain('被 div#mask 盖住')
  })

  it('某一步失败不中断后面的：找不到元素、取值抛错都各记一行，后面照做', async () => {
    const { target, typed } = fakeTarget({ '#name': { x: 1, y: 1 } })
    const actions: PageAction[] = [
      { do: 'click', selector: '#missing' },
      { do: 'eval', js: 'boom' },
      { do: 'type', selector: '#name', text: '麦田' },
      { do: 'eval', js: 'document.title' }
    ]
    const lines = await runPageActions(target, actions)
    expect(lines[0]).toContain('✗ 找不到元素')
    expect(lines[1]).toContain('✗ ReferenceError')
    expect(typed).toEqual(['麦田'])
    expect(lines[3]).toBe('4. eval → 42')
  })

  it('按键发 keyDown / char / keyUp；刷新等到页面加载完', async () => {
    const { target, inputs, reloads } = fakeTarget({})
    const lines = await runPageActions(target, [{ do: 'press', key: 'a' }, { do: 'press', key: 'Enter' }, { do: 'reload' }])
    expect(inputs.map(e => `${e.type}:${e.keyCode}`)).toEqual(['keyDown:a', 'char:a', 'keyUp:a', 'keyDown:Enter', 'keyUp:Enter'])
    expect(reloads()).toBe(1)
    expect(lines[2]).toContain('页面已刷新')
  })

  it('刷新后交给 settle 等页面重新就绪（上限 1.5 秒），不再固定干等', async () => {
    const { target } = fakeTarget({})
    const caps: number[] = []
    const started = Date.now()
    const lines = await runPageActions(target, [{ do: 'reload' }], async (capMs) => { caps.push(capMs) })
    expect(caps).toEqual([1500])
    expect(Date.now() - started).toBeLessThan(500)
    expect(lines[0]).toContain('页面已刷新')
  })

  it('按住：先按下、期间连发 keydown（标成自动重复）、到时间松开', async () => {
    const { target, inputs } = fakeTarget({})
    const lines = await runPageActions(target, [{ do: 'hold', key: 'w', ms: 200 }])
    expect(inputs[0]).toEqual({ type: 'keyDown', keyCode: 'w' })
    expect(inputs.at(-1)).toEqual({ type: 'keyUp', keyCode: 'w' })
    expect(inputs.filter(e => Array.isArray(e.modifiers)).length).toBeGreaterThanOrEqual(3)
    expect(lines[0]).toBe('1. hold w 200ms ✓')
  })

  it(`超过 ${PAGE_ACTIONS_MAX} 步只做前面的，并说明剩下的没做`, async () => {
    const { target } = fakeTarget({})
    const lines = await runPageActions(target, Array.from({ length: PAGE_ACTIONS_MAX + 3 }, () => ({ do: 'wait', ms: 0 }) as PageAction))
    expect(lines).toHaveLength(PAGE_ACTIONS_MAX + 1)
    expect(lines.at(-1)).toContain('后面 3 步没做')
  })
})
