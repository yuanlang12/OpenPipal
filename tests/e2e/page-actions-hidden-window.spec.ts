import { expect, test } from '@playwright/test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'

/**
 * render_artifact「上手用一遍」依赖的那条机制：**隐藏窗口**里用 sendInputEvent 发的点击 / 按键，页面真的收得到，
 * 而且是可信事件（isTrusted）。单测用假 webContents 验不了这个——它是 Electron 的行为，得在真 Electron 里量。
 * 不调模型。
 */
test.describe('隐藏窗口里的真实操作', () => {
  let app: IsolatedElectron | null = null
  test.afterEach(async () => { await app?.dispose(); app = null })

  test('点击、按键、输入、刷新后存档都生效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'page-actions-'))
    const file = join(dir, 'index.html')
    writeFileSync(file, `<!doctype html><meta charset="utf-8"><body style="margin:0">
      <div style="height:1400px"></div>
      <button id="add" style="width:120px;height:40px">加一</button><input id="name"><span id="count">0</span><span id="log"></span>
      <script>
        let n = Number(localStorage.getItem('n') || 0); const show = () => { document.getElementById('count').textContent = n }; show()
        document.getElementById('add').addEventListener('click', e => { n += 1; localStorage.setItem('n', n); show(); document.getElementById('log').textContent += e.isTrusted ? 'T' : 'F' })
        document.addEventListener('keydown', e => { if (e.key === 'w') { window.wDown = (window.wDown || 0) + 1; window.wRepeat = (window.wRepeat || 0) + (e.repeat ? 1 : 0); window.wHeld = true; return } document.getElementById('log').textContent += '[' + e.key + ']' })
        document.addEventListener('keyup', e => { if (e.key === 'w') window.wHeld = false })
      </script>`)
    app = await launchIsolatedElectron({ env: { OPENPIPAL_HTTP_PORT: '3141' } })
    await app.app.firstWindow()

    const result = await app.app.evaluate(async ({ BrowserWindow }, target) => {
      const win = new BrowserWindow({ show: false, width: 1280, height: 900, useContentSize: true, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
      const wc = win.webContents
      const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
      await win.loadURL('file://' + target)
      await sleep(500)
      const click = async (selector: string): Promise<void> => {
        const at = await wc.executeJavaScript(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
        wc.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y })
        wc.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 })
        await sleep(250)
      }
      await click('#add')
      await click('#add')
      await wc.executeJavaScript(`document.querySelector('#name').focus()`)
      await wc.insertText('麦田')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
      await sleep(200)
      // 按住 w 300ms：页面应当看到一次按下 + 若干次自动重复，期间处于"按着"的状态，最后松开
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'w' })
      for (let held = 0; held < 300; held += 50) { await sleep(50); wc.sendInputEvent({ type: 'keyDown', keyCode: 'w', modifiers: ['isAutoRepeat'] }) }
      const heldMid = await wc.executeJavaScript(`window.wHeld === true`)
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'w' })
      await sleep(100)
      const hold = await wc.executeJavaScript(`({ down: window.wDown, repeat: window.wRepeat, heldAfter: window.wHeld })`)
      const before = await wc.executeJavaScript(`({ count: document.querySelector('#count').textContent, log: document.querySelector('#log').textContent, name: document.querySelector('#name').value })`)
      await new Promise<void>(resolve => { wc.once('did-finish-load', () => resolve()); wc.reload() })
      await sleep(300)
      const after = await wc.executeJavaScript(`document.querySelector('#count').textContent`)
      win.destroy()
      return { before, after, heldMid, hold }
    }, file)

    expect(result.before.count).toBe('2')
    expect(result.before.log).toBe('TT[Enter]')
    expect(result.before.name).toBe('麦田')
    expect(result.after).toBe('2')
    expect(result.heldMid).toBe(true)
    expect(result.hold.down).toBeGreaterThanOrEqual(4)
    expect(result.hold.repeat).toBeGreaterThanOrEqual(3)
    expect(result.hold.heldAfter).toBe(false)
  })
})
