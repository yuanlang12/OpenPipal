import { expect, test } from '@playwright/test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { launchIsolatedElectron } from './helpers'
import { realModelConfig } from './live-helpers'

/**
 * 真机验收：外部应用经 ACP 接进来时，(A) 它注入的 MCP 工具返回的图片真的到了模型眼前，
 * (B) 它在 session/new 里要的思考深度真的进了发给模型的请求。
 *
 * 全是真的：真 Electron 主进程、真 HTTP/SSE、真适配器经 stdio 说 ACP v1、真模型。
 * 只有 HOME 是隔离的临时目录，端口用 3143（不碰用户自己开着的 App 的 3031）。
 *
 * A 的判据不靠"模型说它看了图"：图上写的是每次从词表现抽的英文单词，工具返回的文字里没有它，
 * 模型答得出来就只能是从图上读的。B 的判据是主进程日志里那一行「[Thinking] … 请求体: …」。
 *
 *   npx electron-vite build && npm --prefix openpipal-acp run build
 *   OPENPIPAL_ACP_IMAGE_LIVE=1 OPENPIPAL_LIVE_PRESET=openai npx playwright test acp-mcp-image-live
 *
 * OPENPIPAL_LIVE_AS_CUSTOM_RESPONSES=<模型名|1>：把预设改成「自定义服务商 + OpenAI Responses 接口」再跑
 * （外部应用的配法；2026-11-16 那次传 high 照发 low 就出在这条组合上）。给模型名就顺带换模型，如 gpt-6.1-terra。
 */
const LIVE = !!process.env.OPENPIPAL_ACP_IMAGE_LIVE
const PORT = 3143
const BASE_URL = `http://127.0.0.1:${PORT}`
const ARTIFACTS = 'tests/artifacts/acp-mcp-image'
const mainEntry = join(process.cwd(), 'out', 'main', 'index.js')
const adapterEntry = join(process.cwd(), 'openpipal-acp', 'dist', 'index.js')
const cardServer = resolve('tests/fixtures/mcp-image-card-server.mjs')

interface AcpClient {
  updates: Array<{ sessionId: string; update: any }>
  call(method: string, params?: unknown, timeoutMs?: number): Promise<any>
  stop(): void
}

function startAdapter(home: string, say: (line: string) => void): AcpClient {
  const child = spawn(process.execPath, [adapterEntry], {
    env: { ...process.env, HOME: home, USERPROFILE: home, OPENPIPAL_BASE_URL: BASE_URL },
    stdio: ['pipe', 'pipe', 'pipe']
  }) as ChildProcessWithoutNullStreams
  let buffer = ''
  let nextId = 1
  const pending = new Map<number, (message: any) => void>()
  const updates: AcpClient['updates'] = []
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      if (message.method === 'session/update') {
        updates.push(message.params)
      } else if (message.method && message.id !== undefined) {
        // 授权请求一律点「允许一次」：这条用例验的是图片和思考深度，不是权限
        say(`[acp] 反向请求 ${message.method} → allow_once`)
        child.stdin.write(`${JSON.stringify({
          jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } }
        })}\n`)
      } else if (pending.has(message.id)) {
        pending.get(message.id)!(message)
        pending.delete(message.id)
      }
    }
  })
  child.stderr.on('data', (chunk: Buffer) => say(`[adapter] ${String(chunk).trimEnd()}`))
  return {
    updates,
    call(method, params, timeoutMs = 30_000) {
      const id = nextId++
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Timeout waiting for ${method}`))
        }, timeoutMs)
        pending.set(id, (message) => {
          clearTimeout(timer)
          resolvePromise(message)
        })
      })
    },
    stop() { child.kill('SIGTERM') }
  }
}

/** 起那个只有一个工具的 HTTP MCP 服务器，拿到它这次抽的单词和地址 */
async function startCardServer(callLog: string): Promise<{ word: string; url: string; stop(): void }> {
  const child = spawn(process.execPath, [cardServer], {
    env: { ...process.env, CARD_CALL_LOG: callLog, CARD_PNG_OUT: resolve(ARTIFACTS, 'card.png') },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const line = await new Promise<string>((resolveLine, reject) => {
    const timer = setTimeout(() => reject(new Error('单词卡 MCP 服务器没起来')), 10_000)
    child.stdout!.once('data', (chunk: Buffer) => {
      clearTimeout(timer)
      resolveLine(String(chunk).split('\n')[0])
    })
  })
  const { word, url } = JSON.parse(line) as { word: string; url: string }
  return { word, url, stop: () => { child.kill('SIGTERM') } }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  throw new Error(`Timeout waiting for ${what}`)
}

/**
 * 从「[Thinking] … 请求体: …」里取这次请求真正带出去的思考档位。
 * 支持对话中途换档的 Responses 模型，顶层 reasoning.effort 恒为 medium，真正的档位在
 * configuration_update 上；别的模型就在顶层 reasoning.effort / reasoning_effort。先看前者。
 */
function requestEffort(line: string): string | undefined {
  return /configuration_update=\{"effort":"([a-z]+)"/.exec(line)?.[1]
    ?? /reasoning=\{"effort":"([a-z]+)"/.exec(line)?.[1]
    ?? /reasoning_effort="([a-z]+)"/.exec(line)?.[1]
}

/** 这条会话里模型说出来的全部正文 */
function replyText(client: AcpClient, sessionId: string, from = 0): string {
  return client.updates.slice(from)
    .filter(item => item.sessionId === sessionId && item.update?.sessionUpdate === 'agent_message_chunk')
    .map(item => item.update.content?.text || '')
    .join('')
}

test.describe('ACP 外部应用：工具返回的图片到模型，思考深度按会话指定', () => {
  test.skip(!LIVE, '真调模型，默认不跑（OPENPIPAL_ACP_IMAGE_LIVE=1 打开）')
  test.setTimeout(10 * 60 * 1000)

  test('模型读得出图上的随机单词；带了思考深度就是那一档，不带仍是 low', async () => {
    const saved = await realModelConfig()
    expect(saved, '本机没有可用的模型配置').not.toBeNull()
    const asCustomResponses = process.env.OPENPIPAL_LIVE_AS_CUSTOM_RESPONSES?.trim()
    const modelConfig = asCustomResponses
      ? {
          ...saved,
          provider: 'custom',
          apiFormat: 'openai-responses',
          supportsThinking: true,
          ...(asCustomResponses !== '1' ? { model: asCustomResponses } : {})
        }
      : saved
    expect(existsSync(mainEntry), '先 npx electron-vite build').toBe(true)
    expect(existsSync(adapterEntry), '先 npm --prefix openpipal-acp run build').toBe(true)

    mkdirSync(ARTIFACTS, { recursive: true })
    const logPath = join(ARTIFACTS, 'run.log')
    const callLog = resolve(ARTIFACTS, 'calls.log')
    rmSync(logPath, { force: true })
    rmSync(callLog, { force: true })
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* ignore */ } }

    const cards = await startCardServer(callLog)
    say(`起跑 模型=${String(modelConfig!.model)} provider=${String(modelConfig!.provider)} apiFormat=${String(modelConfig!.apiFormat ?? '-')} 单词=${cards.word} MCP=${cards.url}`)
    const { app, home, dispose } = await launchIsolatedElectron({
      entry: mainEntry,
      config: { role: 'general', modelConfig },
      env: { OPENPIPAL_HTTP_PORT: String(PORT) }
    })
    const mainLog: string[] = []
    const onMain = (chunk: Buffer): void => {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue
        mainLog.push(line)
        say(`[main] ${line.trimEnd()}`)
      }
    }
    app.process().stdout?.on('data', onMain)
    app.process().stderr?.on('data', onMain)
    let client: AcpClient | undefined

    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      // 就绪的唯一可信信号：我们这个 home 里出现了本机令牌，且我们这个端口在答
      const tokenPath = join(home, '.openpipal', 'acp-mcp.token')
      await waitFor(async () => {
        try {
          return (await readFile(tokenPath, 'utf8')).trim().length > 0 && (await fetch(`${BASE_URL}/health`)).ok
        } catch { return false }
      }, `本实例的 :${PORT} 就绪`)

      client = startAdapter(home, say)
      const init = await client.call('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'acp-mcp-image-live', version: '1.0.0' }
      })
      expect(init.result?.protocolVersion).toBe(1)

      // ---- A + B：会话带上思考深度，并注入只有一个工具的 HTTP MCP 服务器 ----
      const created = await client.call('session/new', {
        cwd: home,
        mcpServers: [{ type: 'http', name: 'cards', url: cards.url, headers: [] }],
        _meta: { 'openpipal.io/thinkingLevel': 'high' }
      }, 60_000)
      expect(created.error, JSON.stringify(created.error)).toBeUndefined()
      const sessionId: string = created.result.sessionId
      const short = sessionId.slice(0, 8)
      const thinkingOption = (created.result.configOptions || []).find((item: any) => item.id === 'openpipal.thinking')
      say(`[验收] session/new 返回的思考深度配置项: ${JSON.stringify(thinkingOption)}`)
      expect(thinkingOption, '这个模型调不了思考档位，B 验不了——换一个能调档位的预设再跑').toBeTruthy()
      expect(thinkingOption.category).toBe('thought_level')
      expect(thinkingOption.currentValue).toBe('high')
      // 要了什么、落实了什么，session/new 自己回给调用方
      const report = created.result._meta?.['openpipal.io/thinkingLevel']
      say(`[验收] session/new 返回的思考深度落实情况: ${JSON.stringify(report)}`)
      expect(report).toMatchObject({ requested: 'high', applied: 'high' })

      const prompt = await client.call('session/prompt', {
        sessionId,
        prompt: [{
          type: 'text',
          text: '用 mcp_execute 调用 cards 服务器的 show_card 工具取出单词卡，然后告诉我卡片图片上写的英文单词是什么。只回答那个单词。'
        }]
      }, 6 * 60 * 1000)
      expect(prompt.error, JSON.stringify(prompt.error)).toBeUndefined()
      const answer = replyText(client, sessionId)
      say(`[验收A] 图上的单词=${cards.word} 模型回答=${answer.replace(/\s+/g, ' ').slice(0, 300)}`)

      // 工具真被调了、图真附上了（主进程自己记的账）
      expect(existsSync(callLog) && readFileSync(callLog, 'utf8').includes('show_card'), 'show_card 没被调用').toBe(true)
      const attached = mainLog.find(line => line.includes('[MCP] mcp_execute 完成') && line.includes('附图: 1 张'))
      say(`[验收A] 主进程附图记录: ${attached}`)
      expect(attached, '主进程没有把图片附进 mcp_execute 的结果').toBeTruthy()
      // 模型答对：单词只在图上
      expect(answer.toUpperCase().replace(/[^A-Z]/g, '')).toContain(cards.word)

      // B：这条会话发给模型的请求就是 high
      const highLines = mainLog.filter(line => line.includes('[Thinking]') && line.includes(`conv=${short}`))
      say(`[验收B] 带思考深度的会话: ${highLines[0]}`)
      expect(highLines.length, '没有这条会话的 [Thinking] 日志').toBeGreaterThan(0)
      for (const line of highLines) expect(line).toContain('档位=high')
      const highEfforts = [...new Set(highLines.map(requestEffort))]
      say(`[验收B] 带思考深度的会话，请求体里的档位: ${highEfforts.join(',')}`)

      // ---- B 的另一半：不带思考深度，仍是 low ----
      const plain = await client.call('session/new', { cwd: home, mcpServers: [] }, 60_000)
      const plainId: string = plain.result.sessionId
      const plainShort = plainId.slice(0, 8)
      expect((plain.result.configOptions || []).find((item: any) => item.id === 'openpipal.thinking')?.currentValue).toBe('low')
      const plainPrompt = await client.call('session/prompt', {
        sessionId: plainId,
        prompt: [{ type: 'text', text: '只回复两个字：收到' }]
      }, 3 * 60 * 1000)
      expect(plainPrompt.error, JSON.stringify(plainPrompt.error)).toBeUndefined()
      const lowLines = mainLog.filter(line => line.includes('[Thinking]') && line.includes(`conv=${plainShort}`))
      say(`[验收B] 没带思考深度的会话: ${lowLines[0]}`)
      expect(lowLines.length, '没有这条会话的 [Thinking] 日志').toBeGreaterThan(0)
      for (const line of lowLines) expect(line).toContain('档位=low')
      const lowEfforts = [...new Set(lowLines.map(requestEffort))]
      say(`[验收B] 没带思考深度的会话，请求体里的档位: ${lowEfforts.join(',')}`)
      // 落到请求体上：两条会话各自从头到尾只有一个档位，不带的是 low，带了 high 的不是 low。
      // high 具体发成什么由模型自己的档位表定（有的模型把「高」发成 xhigh），所以只认 high 开头
      expect(lowEfforts, '不带思考深度时请求体里应当只有 low').toEqual(['low'])
      expect(highEfforts).toHaveLength(1)
      expect(highEfforts[0], '带了 high，请求体里却不是 high 一档').toMatch(/high$/)
    } finally {
      client?.stop()
      cards.stop()
      await dispose()
    }
  })
})
