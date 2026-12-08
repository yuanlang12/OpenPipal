/**
 * 本机的上网申请：Pal 的命令在沙箱里默认只连得上装包、取代码那几处，要下一张图、读一个网页时
 * 调 request_site_access 申请，用户点了允许才多放行——只管这一条对话，换对话或重启就没了。
 *
 * 这里沙箱库是替身，验的是我们自己的接线：谁能申请、记在哪、哪条命令带着名单、用完有没有注销。
 * 真沙箱里连不连得上，在 sandbox-behavior-contract.test.ts「这条对话批过的网站」那一组。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-site-access-')))
process.env.OPENPIPAL_ISOLATED_HOME = HOME

const srt = vi.hoisted(() => ({
  wrapWithSandbox: vi.fn(async (command: string) => command),
  registerCommandNetworkLists: vi.fn(),
  unregisterCommandNetworkLists: vi.fn()
}))

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getVersion: () => '0.0.0-test' } }))
vi.mock('@anthropic-ai/sandbox-runtime', () => ({
  SandboxManager: {
    isSupportedPlatform: () => true,
    initialize: vi.fn(),
    isSandboxingEnabled: () => true,
    updateConfig: vi.fn(),
    reset: vi.fn(),
    getConfig: vi.fn(),
    ...srt
  }
}))

const sandbox = await import('../../src/main/sandbox-manager')
const sites = await import('../../src/main/local-site-access')
const { classifyToolRisk, clearSessionApprovals } = await import('../../src/main/pi-security')
const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')

const siteTool = (conversationId?: string) => {
  const bundle = buildPiCoreExecutionTools(HOME, {}, conversationId)
  return { bundle, tool: bundle.tools.find(t => t.name === 'request_site_access') }
}
const run = async (command: string, conversationId?: string) => {
  const bundle = buildPiCoreExecutionTools(HOME, {}, conversationId)
  try {
    return await bundle.executeCode({ command, workingDir: HOME, signal: new AbortController().signal })
  } finally {
    await bundle.dispose()
  }
}

afterAll(() => fs.rmSync(HOME, { recursive: true, force: true }))
beforeEach(() => {
  sites.clearConversationSites()
  for (const fn of Object.values(srt)) fn.mockClear()
})

describe('认哪些网站', () => {
  it('域名和带 *. 的整族都收，顺手去掉协议、路径、端口', () => {
    expect(sites.normalizeLocalSite('https://Upload.Wikimedia.org/x/y.jpg')).toBe('upload.wikimedia.org')
    expect(sites.normalizeLocalSite('*.wikimedia.org')).toBe('*.wikimedia.org')
    expect(sites.normalizeLocalSite('example.com:8443')).toBe('example.com')
  })

  it('IP 不收（可能是路由器、内网服务、本机自己的端口）；整个后缀、空的、不像网站的也不收', () => {
    for (const site of ['192.168.1.1', '127.0.0.1', 'http://10.0.0.8:3000/x', '*.com', 'localhost', '', 'not a site']) {
      expect(sites.normalizeLocalSite(site), site).toBeNull()
    }
  })
})

describe('记在哪', () => {
  it('只记在申请的那条对话名下；新建 / 删除对话时跟着会话级审批一起清', () => {
    expect(sites.allowConversationSite('conv-a', 'https://example.com/a.png')).toEqual(['example.com'])
    expect(sites.allowConversationSite('conv-a', '*.wikimedia.org')).toEqual(['example.com', '*.wikimedia.org'])
    expect(sites.allowedConversationSites('conv-b')).toEqual([])
    expect(sites.allowedConversationSites(undefined)).toEqual([])

    sites.allowConversationSite('conv-b', 'example.org')
    clearSessionApprovals('conv-a')
    expect(sites.allowedConversationSites('conv-a')).toEqual([])
    expect(sites.allowedConversationSites('conv-b')).toEqual(['example.org'])
  })

  it('认不出的网站不会悄悄记成别的', () => {
    expect(() => sites.allowConversationSite('conv-a', '192.168.1.1')).toThrow('Not a valid site')
    expect(sites.allowedConversationSites('conv-a')).toEqual([])
  })
})

describe('卡片怎么问', () => {
  it('每次都弹卡，写明是这台电脑上的命令要上哪个网站、为什么', () => {
    expect(classifyToolRisk('request_site_access', { site: 'https://images.example.com/x', reason: '下载片头用的背景图' }))
      .toEqual({ level: 'needs_confirmation', reason: '这台电脑上的命令要访问 images.example.com：下载片头用的背景图', alwaysConfirm: true })
  })

  it('本机申请 IP：不弹卡，直接退回；云电脑那边照旧收', () => {
    expect(classifyToolRisk('request_site_access', { site: '192.168.1.1', reason: 'x' }).level).toBe('risky')
    const cloud = { cloudComputer: { staysLocal: () => false } }
    expect(classifyToolRisk('request_site_access', { site: '8.8.8.8', reason: 'x' }, cloud).reason).toBe('云电脑要访问 8.8.8.8：x')
  })
})

describe('沙箱没开时', () => {
  it('没有这个工具（那时命令上网不经名单，每条命令本来就要用户点头）', async () => {
    expect(sandbox.isSandboxed()).toBe(false)
    const { bundle, tool } = siteTool('conv-a')
    expect(tool).toBeUndefined()
    await bundle.dispose()
  })
})

describe('沙箱开着时', () => {
  beforeAll(async () => {
    expect(await sandbox.initSandbox()).toBe(true)
  })
  afterAll(async () => {
    await sandbox.resetSandbox()
  })

  it('有对话的才有这个工具；默认连得上哪些写在工具说明里，模型服务的域不列', async () => {
    const { bundle, tool } = siteTool('conv-a')
    expect(tool?.description).toContain('registry.npmjs.org')
    expect(tool?.description).toContain('github.com')
    expect(tool?.description).not.toContain('api.anthropic.com')
    await bundle.dispose()

    const anonymous = siteTool(undefined)
    expect(anonymous.tool).toBeUndefined()
    await anonymous.bundle.dispose()
  })

  it('用户点了允许之后跑到这里：记到这条对话名下，告诉 AI 现在多连得上哪些', async () => {
    const { bundle, tool } = siteTool('conv-a')
    const result = await tool!.execute('call-1', { site: 'https://example.com/x.png', reason: '下图' }, undefined, undefined, bundle.toolContext)
    expect(JSON.stringify(result.content)).toContain('example.com')
    expect(sites.allowedConversationSites('conv-a')).toEqual(['example.com'])
    await bundle.dispose()

    // 下一轮的工具说明里带上批过的
    const next = siteTool('conv-a')
    expect(next.tool?.description).toContain('example.com')
    await next.bundle.dispose()
  })

  it('没批过任何网站：命令照原来的包法，不登记名单', async () => {
    const result = await run('printf plain', 'conv-a')
    expect(result.stdout).toBe('plain')
    expect(srt.registerCommandNetworkLists).not.toHaveBeenCalled()
    expect(srt.wrapWithSandbox.mock.calls.at(-1)).toHaveLength(1)
  })

  it('批过的：只有这条对话的命令带着名单，编号猜不到，命令一结束就注销', async () => {
    sites.allowConversationSite('conv-a', 'example.com')

    const result = await run('printf granted', 'conv-a')
    expect(result.stdout).toBe('granted')
    expect(srt.registerCommandNetworkLists).toHaveBeenCalledTimes(1)
    const [commandId, lists] = srt.registerCommandNetworkLists.mock.calls[0]
    expect(lists).toEqual({ allowedDomains: ['example.com'] })
    // 沙箱库的硬要求：至少 16 字节随机数（base64url 22 个字符），短了它直接抛错
    expect(commandId).toMatch(/^[A-Za-z0-9_-]{22,}$/)
    expect(srt.wrapWithSandbox.mock.calls.at(-1)?.[4]).toEqual({ commandId })
    expect(srt.unregisterCommandNetworkLists).toHaveBeenCalledWith(commandId)

    // 每条命令各用各的编号
    await run('printf again', 'conv-a')
    expect(srt.registerCommandNetworkLists.mock.calls[1][0]).not.toBe(commandId)

    // 别的对话、没有对话的（子助手）不带
    srt.registerCommandNetworkLists.mockClear()
    await run('printf other', 'conv-b')
    await run('printf anonymous', undefined)
    expect(srt.registerCommandNetworkLists).not.toHaveBeenCalled()
  })

  it('包命令那一步失败：命令不跑，登记过的名单也注销掉', async () => {
    sites.allowConversationSite('conv-a', 'example.com')
    srt.wrapWithSandbox.mockRejectedValueOnce(new Error('synthetic SRT failure'))
    await expect(run('printf must-not-run', 'conv-a')).rejects.toThrow('synthetic SRT failure')
    expect(srt.unregisterCommandNetworkLists).toHaveBeenCalledWith(srt.registerCommandNetworkLists.mock.calls[0][0])
  })
})
