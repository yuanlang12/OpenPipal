/**
 * 团队接口的客户端那一半（服务端那一半是 src/main/http-team-routes.ts，设计稿 §12 第 1 段）。
 *
 * 把 `window.api` 里团队那一组方法照桌面 preload 的名字、参数和返回值实现一遍，走 HTTP 路由和事件流。
 * 不认环境：谁给一个"已经带上口令的 fetch"谁就能用——浏览器里的界面、测试进程都一样。
 * 口令怎么来、界面怎么摆不归这里管。
 */
export interface TeamApiTransport {
  /** 服务地址，如 http://127.0.0.1:3031（不带结尾的斜杠） */
  base: string
  /** 已经带上口令的 fetch */
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  /** 事件流断了之后隔多久重连（毫秒）；测试里调小 */
  reconnectMs?: number
}

type TeamStatus = 'paused' | 'archived'
export type LibraryConflict = 'replace' | 'keep' | 'skip'
export interface LibraryAddResult { added: string[]; skipped: string[]; failed: Array<{ name: string; reason: 'too-big' | 'unsupported' | 'failed' }> }

export function createTeamApi({ base, fetch, reconnectMs = 2000 }: TeamApiTransport) {
  const enc = encodeURIComponent
  async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    })
    if (!res.ok) {
      const detail = await res.json().then((data: { error?: string }) => data?.error, () => undefined)
      throw new Error(detail || `${method} ${path} → ${res.status}`)
    }
    return res.json() as Promise<T>
  }

  // ---- 事件流：有人订阅才连，没人订阅就断；断了自己重连 ----
  const teamListeners = new Set<(teamId: string) => void>()
  const peerListeners = new Set<(conversationId: string, from: string) => void>()
  let stream: AbortController | null = null
  const dispatch = (event: { type?: string; teamId?: string; conversationId?: string; from?: string }): void => {
    if (event.type === 'team-changed' && event.teamId) teamListeners.forEach(cb => cb(event.teamId!))
    else if (event.type === 'peer-turn' && event.conversationId) peerListeners.forEach(cb => cb(event.conversationId!, event.from ?? ''))
  }
  async function pump(control: AbortController): Promise<void> {
    while (!control.signal.aborted) {
      try {
        const res = await fetch(`${base}/api/events`, { signal: control.signal })
        const reader = res.ok ? res.body?.getReader() : undefined
        if (reader) {
          const decoder = new TextDecoder()
          let buffer = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''
            for (const line of lines) {
              if (!line.startsWith('data: ')) continue // 心跳那种注释行不管
              try { dispatch(JSON.parse(line.slice(6))) } catch { /* 坏的一行跳过 */ }
            }
          }
        }
      } catch { /* 断了：下面等一会儿再连 */ }
      if (control.signal.aborted) return
      await new Promise(resolve => setTimeout(resolve, reconnectMs))
    }
  }
  function subscribe<T>(set: Set<T>, cb: T): () => void {
    set.add(cb)
    if (!stream) {
      stream = new AbortController()
      void pump(stream)
    }
    return () => {
      set.delete(cb)
      if (teamListeners.size === 0 && peerListeners.size === 0 && stream) {
        stream.abort()
        stream = null
      }
    }
  }

  return {
    listTeams: () => call<any[]>('GET', '/api/teams'),
    getTeam: (id: string) => call('GET', `/api/teams/${enc(id)}`),
    foundTeam: () => call('POST', '/api/teams', { found: true }),
    createTeam: (data: { name: string; tier?: 'readonly' | 'auto' | 'full'; charter?: string }) => call('POST', '/api/teams', data),
    writeTeamMd: (id: string, content: string) => call<{ ok: boolean }>('PUT', `/api/teams/${enc(id)}/team-md`, { content }),
    deleteTeam: (id: string) => call<{ ok: boolean }>('DELETE', `/api/teams/${enc(id)}`),
    readTeamFile: async (id: string, relPath: string) => (await call<{ content: string | null }>('GET', `/api/teams/${enc(id)}/file?rel=${enc(relPath)}`)).content,
    listTeamOutputs: (id: string, sinceMs?: number, untilMs?: number, paths?: string[], within?: string, outsideTasks?: boolean) =>
      call<Array<{ rel: string; size: number; mtime: number; path: string; title?: string }>>('POST', `/api/teams/${enc(id)}/outputs`, { sinceMs, untilMs, paths, within, outsideTasks }),
    ensureTeamMain: (id: string, channel?: string) => call<{ ok: true; conversationId: string } | { ok: false; error: string }>('POST', `/api/teams/${enc(id)}/main`, { channel }),
    listTeamThreads: (id: string, channel?: string) => call<any[]>('GET', `/api/teams/${enc(id)}/threads${channel ? `?channel=${enc(channel)}` : ''}`),
    stopTeamThread: (threadId: string) => call<{ ok: boolean }>('POST', `/api/team-threads/${enc(threadId)}/stop`, {}),
    resolveTeamThread: (threadId: string, resolved?: boolean) => call<{ ok: boolean }>('POST', `/api/team-threads/${enc(threadId)}/resolve`, { resolved: resolved !== false }),
    setTeamStatus: (id: string, status: TeamStatus | null) => call<{ ok: boolean; stopped: number }>('POST', `/api/teams/${enc(id)}/status`, { status }),
    listTeamLibrary: (id: string) => call<Array<{ name: string; path: string; dir: boolean; size: number; files: number; mtime: number }>>('GET', `/api/teams/${enc(id)}/library`),
    /** 浏览器里没有本机路径：把文件内容（base64）传上去，落进资料库。重名默认两份都留 */
    uploadToTeamLibrary: (id: string, file: { name: string; data: string }, onConflict: LibraryConflict = 'keep') =>
      call<LibraryAddResult>('PUT', `/api/teams/${enc(id)}/library`, { ...file, onConflict }),
    removeFromTeamLibrary: (id: string, name: string) => call<{ ok: boolean }>('DELETE', `/api/teams/${enc(id)}/library/${enc(name)}`),
    saveTeamMemory: (id: string, name: string, content: string) => call<{ ok: boolean }>('PUT', `/api/teams/${enc(id)}/memory/${enc(name)}`, { content }),
    removeTeamMemory: (id: string, name: string) => call<{ ok: boolean }>('DELETE', `/api/teams/${enc(id)}/memory/${enc(name)}`),
    getUsageByConversation: (ids: string[]) => call<Record<string, { tokens: number; cost: number; calls: number; models: Array<{ model: string; tokens: number; builtin?: boolean }> }>>('POST', '/api/usage/by-conversation', { ids }),
    /** 这个团队的自动化（桌面的 listTasks 是全量，界面自己按团队筛；这里服务端先筛好） */
    listTeamTasks: (teamId: string) => call<any[]>('GET', `/api/tasks?teamId=${enc(teamId)}`),
    createTeamTask: (data: Record<string, unknown> & { teamId: string }) => call('POST', '/api/tasks', data),
    onTeamChanged: (callback: (teamId: string) => void) => subscribe(teamListeners, callback),
    onPeerTurn: (callback: (conversationId: string, from: string) => void) => subscribe(peerListeners, callback)
  }
}

export type TeamApi = ReturnType<typeof createTeamApi>
