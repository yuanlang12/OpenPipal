/**
 * 应用后端用自己的 Pal——一个薄壳，随 OpenPipal 一起带着，应用不用自己装任何东西。
 *
 * 一个带界面的应用（插件里的 MCP server）想让 AI 帮着做点事时，不用自己接模型、不用带 key：
 * 它的插件里放一份 `agents/<名字>.md`（那就是它的 Pal），启动时 OpenPipal 会把怎么找到自己交给它
 * （几个环境变量）。这里做的只是把标准的 ACP 那几步包成两个函数：
 *
 *   const { connectPal } = await import(process.env.OPENPIPAL_PAL_CLIENT)
 *   const pal = await connectPal()                       // 起适配器 → initialize → session/new
 *   const { text } = await pal.prompt('把这几件事排个先后：…', { onText: chunk => … })
 *   pal.close()
 *
 * 底下是官方 ACP SDK 的客户端一侧，说的是标准 ACP；不想用这个薄壳的，照 OPENPIPAL_ACP_COMMAND 自己起适配器、
 * 用任何 ACP 客户端库都行。
 *
 * Pal 要做需要用户点头的事时，确认框由 OpenPipal 画在应用页上、由用户回答，不会来问这里。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION, type Client } from '@agentclientprotocol/sdk'

export interface PalInfo {
  id: string
  name: string
  description: string
}

export interface PalPromptHandlers {
  /** Pal 说的话，一段段到 */
  onText?: (chunk: string) => void
  /** Pal 的思考，一段段到 */
  onThought?: (chunk: string) => void
  /** 原样的 ACP session/update（想自己画工具步骤的用它） */
  onUpdate?: (update: unknown) => void
  /** 中途停下 */
  signal?: AbortSignal
}

export interface PalSession {
  sessionId: string
  /** 说一句，等它做完。同一个 session 里接着说就是接着聊 */
  prompt(text: string, handlers?: PalPromptHandlers): Promise<{ text: string; stopReason: string }>
  /** 用完关掉（适配器进程一起退） */
  close(): void
}

/** 这个应用能用的 Pal（它的插件里 agents/ 下的那几个）。不在 OpenPipal 里跑、或者插件没带 Pal 时是空的 */
export function listPals(): PalInfo[] {
  try {
    const parsed: unknown = JSON.parse(process.env.OPENPIPAL_APP_PALS || '[]')
    return Array.isArray(parsed) ? parsed.filter((p): p is PalInfo => !!p && typeof (p as PalInfo).id === 'string') : []
  } catch {
    return []
  }
}

/** 在 OpenPipal 里跑、并且带了 Pal 吗 */
export function palAvailable(): boolean {
  return !!process.env.OPENPIPAL_ACP_COMMAND && listPals().length > 0
}

export async function connectPal(palId?: string): Promise<PalSession> {
  const pals = listPals()
  const pal = palId ? pals.find(p => p.id === palId || p.name === palId) : pals[0]
  if (!process.env.OPENPIPAL_ACP_COMMAND || !pal) {
    throw new Error('这个应用现在用不了 Pal：它没在 OpenPipal 里运行，或者它的插件里没有 agents/<名字>.md')
  }
  const launch = JSON.parse(process.env.OPENPIPAL_ACP_COMMAND) as { command: string; args: string[]; env?: Record<string, string> }
  const child: ChildProcess = spawn(launch.command, launch.args, {
    env: { ...process.env, ...(launch.env || {}) },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const exited = new Promise<never>((_, reject) => {
    child.once('error', reject)
    child.once('exit', code => reject(new Error(`OpenPipal 的 ACP 适配器退出了（${code ?? '被结束'}）`)))
  })
  exited.catch(() => undefined)

  let handlers: PalPromptHandlers = {}
  let collected = ''
  const client: Client = {
    // 应用的 Pal 要授权时 OpenPipal 自己问用户，不经过这里；真被问到（老版本）一律不答应
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    sessionUpdate: async ({ update }) => {
      handlers.onUpdate?.(update)
      const content = (update as { content?: { type?: string; text?: string } }).content
      if (content?.type !== 'text' || typeof content.text !== 'string' || !content.text) return
      if (update.sessionUpdate === 'agent_message_chunk') {
        collected += content.text
        handlers.onText?.(content.text)
      } else if (update.sessionUpdate === 'agent_thought_chunk') {
        handlers.onThought?.(content.text)
      }
    }
  }
  const connection = new ClientSideConnection(
    () => client,
    ndJsonStream(
      Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>
    )
  )
  const close = (): void => { if (!child.killed) child.kill() }
  try {
    await Promise.race([connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }), exited])
    const session = await Promise.race([
      connection.newSession({ cwd: process.cwd(), mcpServers: [], _meta: { 'openpipal.io/agentId': pal.id } }),
      exited
    ])
    return {
      sessionId: session.sessionId,
      close,
      prompt: async (text, promptHandlers = {}) => {
        handlers = promptHandlers
        collected = ''
        const cancel = (): void => { void connection.cancel({ sessionId: session.sessionId }) }
        promptHandlers.signal?.addEventListener('abort', cancel, { once: true })
        try {
          if (promptHandlers.signal?.aborted) cancel()
          const result = await Promise.race([
            connection.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text }] }),
            exited
          ])
          return { text: collected, stopReason: result.stopReason }
        } finally {
          promptHandlers.signal?.removeEventListener('abort', cancel)
          handlers = {}
        }
      }
    }
  } catch (error) {
    close()
    throw error
  }
}
