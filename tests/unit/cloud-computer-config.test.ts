/**
 * 云电脑配置与「测试连接」的契约锁：
 * ① 展示口径：key 恒掩码，configured 只看有没有保存 key（没有内置回退）
 * ② 保存/清除：空 key = 保留原值；原本没有值时不写空壳
 * ③ 测试连接：真开一台 → 截图 → 无论成败都删掉；错误里不回显 key
 * ④ 上网名单：缺省只放常用开发网站；网站写法收成服务商认的样子，认不出的不收；删 key 时名单留着
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-cloud-computer-'))
process.env.OPENPIPAL_ISOLATED_HOME = TMP
const CONFIG_PATH = path.join(TMP, '.openpipal', 'config.json')
fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })

const sdk = vi.hoisted(() => {
  class AuthenticationError extends Error {}
  class RateLimitError extends Error {}
  class TimeoutError extends Error {}
  return {
    AuthenticationError,
    RateLimitError,
    TimeoutError,
    create: vi.fn(),
    screenshot: vi.fn(),
    kill: vi.fn()
  }
})

vi.mock('@e2b/desktop', () => ({
  Sandbox: { create: sdk.create },
  AuthenticationError: sdk.AuthenticationError,
  RateLimitError: sdk.RateLimitError,
  TimeoutError: sdk.TimeoutError
}))

const cm = await import('../../src/main/config-manager')
const cc = await import('../../src/main/cloud-computer')
const NETWORK_DEFAULTS = { network: 'limited', allowedSites: cm.DEFAULT_CLOUD_ALLOWED_SITES }

beforeEach(() => {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ configVersion: 2 }, null, 2))
  sdk.create.mockReset().mockResolvedValue({ screenshot: sdk.screenshot, kill: sdk.kill })
  sdk.screenshot.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]))
  sdk.kill.mockReset().mockResolvedValue(true)
})

describe('配置', () => {
  it('没保存时 configured=false、key 为空', () => {
    expect(cm.getCloudComputerConfig()).toEqual({ provider: 'e2b', apiKey: '', idleMinutes: 10, ...NETWORK_DEFAULTS })
    expect(cm.getCloudComputerConfigForDisplay()).toEqual({ provider: 'e2b', apiKey: '', idleMinutes: 10, ...NETWORK_DEFAULTS, configured: false })
  })

  it('保存后展示口径只有掩码，没有明文', () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: '  e2b_secret  ' })
    expect(cm.getCloudComputerConfig().apiKey).toBe('e2b_secret')
    const shown = cm.getCloudComputerConfigForDisplay()
    expect(shown.configured).toBe(true)
    expect(JSON.stringify(shown)).not.toContain('e2b_secret')
  })

  it('空 key 保存 = 保留原值；原本没有值时不写空壳', () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: '' })
    expect(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')).cloudComputerConfig).toBeUndefined()
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: 'e2b_first' })
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: '' })
    expect(cm.getCloudComputerConfig().apiKey).toBe('e2b_first')
  })

  it('清除后回到未配置', () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: 'e2b_first' })
    cm.clearCloudComputerConfig()
    expect(cm.getCloudComputerConfigForDisplay().configured).toBe(false)
  })

  it('休眠档位：可以先于 key 单独保存；只带档位时 key 原样保留；不在档位表里的回到 10', () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', idleMinutes: 30 })
    expect(cm.getCloudComputerConfig()).toMatchObject({ provider: 'e2b', apiKey: '', idleMinutes: 30 })
    expect(cm.getCloudComputerConfigForDisplay().configured).toBe(false)
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: 'e2b_first' })
    expect(cm.getCloudComputerConfig()).toMatchObject({ provider: 'e2b', apiKey: 'e2b_first', idleMinutes: 30 })
    cm.saveCloudComputerConfig({ provider: 'e2b', idleMinutes: 5 })
    expect(cm.getCloudComputerConfig()).toMatchObject({ provider: 'e2b', apiKey: 'e2b_first', idleMinutes: 5 })
    cm.saveCloudComputerConfig({ provider: 'e2b', idleMinutes: 7 })
    expect(cm.getCloudComputerConfig().idleMinutes).toBe(10)
  })

  it('删除 key 时调过的休眠档位留着', () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: 'e2b_first', idleMinutes: 60 })
    cm.clearCloudComputerConfig()
    expect(cm.getCloudComputerConfig()).toMatchObject({ provider: 'e2b', apiKey: '', idleMinutes: 60 })
  })
})

describe('上网名单', () => {
  it('网站写法收成服务商认的样子；认不出、整个后缀的不收', () => {
    expect(cm.normalizeCloudSite('https://Docs.Python.org/3/library')).toBe('docs.python.org')
    expect(cm.normalizeCloudSite(' *.Example.com ')).toBe('*.example.com')
    expect(cm.normalizeCloudSite('example.com:8443')).toBe('example.com')
    expect(cm.normalizeCloudSite('1.2.3.4')).toBe('1.2.3.4')
    for (const bad of ['', 'localhost', '*.com', '*', 'exa mple.com', '999.1.1.1', '0.0.0.0', '0.0.0.0/0', '10.0.0.0/8', 'a@b.com']) {
      expect(cm.normalizeCloudSite(bad), bad).toBeNull()
    }
  })

  it('可以先于 key 单独保存；存进去的先收一遍、去重；删光也算数', () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', network: 'open' })
    expect(cm.getCloudComputerConfig().network).toBe('open')
    cm.saveCloudComputerConfig({ provider: 'e2b', allowedSites: ['https://Example.com/', 'example.com', 'not a site'] })
    expect(cm.getCloudComputerConfig()).toMatchObject({ network: 'open', allowedSites: ['example.com'] })
    cm.saveCloudComputerConfig({ provider: 'e2b', allowedSites: [] })
    expect(cm.getCloudComputerConfig().allowedSites).toEqual([])
  })

  it('删 key 时名单和选项留着', () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: 'e2b_first', network: 'open', allowedSites: ['example.com'] })
    cm.clearCloudComputerConfig()
    expect(cm.getCloudComputerConfig()).toEqual({ provider: 'e2b', apiKey: '', idleMinutes: 10, network: 'open', allowedSites: ['example.com'] })
  })
})

describe('测试连接', () => {
  it('没有 key 时不开机，直接提示', async () => {
    expect(await cc.testCloudComputerConnection()).toEqual({ ok: false, errorKey: 'settings.cloudComputer.errors.missingApiKey' })
    expect(sdk.create).not.toHaveBeenCalled()
  })

  it('成功：用临时 key 开机、截图、删机，返回两个耗时', async () => {
    const result = await cc.testCloudComputerConnection('e2b_draft')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.bootMs).toBeGreaterThanOrEqual(0)
      expect(result.screenshotMs).toBeGreaterThanOrEqual(0)
    }
    expect(sdk.create).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'e2b_draft', timeoutMs: expect.any(Number) }))
    expect(sdk.kill).toHaveBeenCalledTimes(1)
  })

  it('不传 key 时用已保存的', async () => {
    cm.saveCloudComputerConfig({ provider: 'e2b', apiKey: 'e2b_saved' })
    await cc.testCloudComputerConnection()
    expect(sdk.create).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'e2b_saved' }))
  })

  it('截图失败也要删机，错误详情里抹掉 key', async () => {
    sdk.screenshot.mockRejectedValue(new Error('upstream said e2b_draft is weird'))
    const result = await cc.testCloudComputerConnection('e2b_draft')
    expect(result).toEqual({
      ok: false,
      errorKey: 'settings.cloudComputer.errors.requestFailed',
      errorParams: { detail: 'upstream said *** is weird' }
    })
    expect(sdk.kill).toHaveBeenCalledTimes(1)
  })

  it('空截图算失败', async () => {
    sdk.screenshot.mockResolvedValue(new Uint8Array())
    expect(await cc.testCloudComputerConnection('e2b_draft')).toEqual({ ok: false, errorKey: 'settings.cloudComputer.errors.emptyScreenshot' })
    expect(sdk.kill).toHaveBeenCalledTimes(1)
  })

  it('key 不对：开机失败，没有机器可删', async () => {
    sdk.create.mockRejectedValue(new sdk.AuthenticationError('Invalid API key'))
    expect(await cc.testCloudComputerConnection('e2b_bad')).toEqual({ ok: false, errorKey: 'settings.cloudComputer.errors.auth' })
    expect(sdk.kill).not.toHaveBeenCalled()
  })

  it('限流与超时各有自己的提示', async () => {
    sdk.create.mockRejectedValueOnce(new sdk.RateLimitError('429'))
    expect(await cc.testCloudComputerConnection('e2b_key')).toMatchObject({ errorKey: 'settings.cloudComputer.errors.rateLimited' })
    sdk.create.mockRejectedValueOnce(new sdk.TimeoutError('slow'))
    expect(await cc.testCloudComputerConnection('e2b_key')).toMatchObject({ errorKey: 'settings.cloudComputer.errors.timeout' })
  })

  it('删机失败不影响测试结果', async () => {
    sdk.kill.mockRejectedValue(new Error('network'))
    expect((await cc.testCloudComputerConnection('e2b_key')).ok).toBe(true)
  })
})
