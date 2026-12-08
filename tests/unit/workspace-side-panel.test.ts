/**
 * 侧边面板只有一块、一条标签栏（2026-11-24）：「+」菜单里的几样各只开一页，关完了落回菜单；
 * 空白浏览器的地址栏只认网址。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { useWorkspaceStore } from '../../src/renderer/src/stores/workspaceStore'
import { addressToUrl } from '../../src/renderer/src/components/workspace/tabs/PreviewTab'
import { resetWorkspaceStore } from './workspace-store-fixture'

describe('侧边面板的标签页', () => {
  beforeEach(() => resetWorkspaceStore('conv-1'))

  it('从菜单开：面板没开就打开；同一样再开只是切过去，不多开一页', () => {
    const ws = useWorkspaceStore.getState()
    const files = ws.openTool('files')
    expect(useWorkspaceStore.getState().open).toBe(true)
    ws.openTool('outputs')
    expect(ws.openTool('files')).toBe(files)
    const { tabs, activeTabId } = useWorkspaceStore.getState()
    expect(tabs.map(tab => tab.kind)).toEqual(['files', 'outputs'])
    expect(activeTabId).toBe(files)
    expect(tabs[0]).toMatchObject({ title: '', titleKey: 'shell.workspace.launcher.files' })
  })

  it('浏览器开的是一页空白预览；已经有一页空白的就切过去', () => {
    const ws = useWorkspaceStore.getState()
    const first = ws.openTool('browser')
    ws.openTab({ kind: 'preview', title: '成绩说明', url: 'file:///w/成绩说明.html' })
    expect(ws.openTool('browser')).toBe(first)
    expect(useWorkspaceStore.getState().tabs.map(tab => tab.url ?? null)).toEqual([null, 'file:///w/成绩说明.html'])
  })

  it('关掉最后一页 → 一页都没开（面板里摆菜单），面板本身不收', () => {
    const ws = useWorkspaceStore.getState()
    const id = ws.openTool('outputs')
    ws.closeTab(id)
    expect(useWorkspaceStore.getState()).toMatchObject({ tabs: [], activeTabId: '', open: true })
  })

  it('窄窗收起、回宽窗打开回来（以前还要单独记文件面板）', () => {
    const ws = useWorkspaceStore.getState()
    ws.openTool('files')
    ws.setNarrow(true)
    expect(useWorkspaceStore.getState()).toMatchObject({ open: false, reopenWhenWide: { panel: true } })
    useWorkspaceStore.getState().setNarrow(false)
    expect(useWorkspaceStore.getState()).toMatchObject({ open: true, reopenWhenWide: { panel: false } })
  })
})

describe('空白浏览器的地址栏', () => {
  it('补协议：域名补 https，本机和 IP 补 http；本来带 http(s) 的原样', () => {
    expect(addressToUrl('example.com')).toBe('https://example.com')
    expect(addressToUrl(' docs.example.com/a?b=1 ')).toBe('https://docs.example.com/a?b=1')
    expect(addressToUrl('localhost:5173')).toBe('http://localhost:5173')
    expect(addressToUrl('192.168.1.8:8080/x')).toBe('http://192.168.1.8:8080/x')
    expect(addressToUrl('HTTP://Example.com')).toBe('HTTP://Example.com')
  })

  it('不像网址的不开（不替用户去搜），别的协议不开', () => {
    expect(addressToUrl('怎么做周报')).toBeNull()
    expect(addressToUrl('hello world.com')).toBeNull()
    expect(addressToUrl('javascript:alert(1)')).toBeNull()
    expect(addressToUrl('file:///etc/passwd')).toBeNull()
    expect(addressToUrl('')).toBeNull()
  })
})
