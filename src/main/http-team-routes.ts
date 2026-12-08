/**
 * 团队的网络接口（设计稿 team-collaboration-design.md §12 第 1 段）。
 *
 * 团队界面用到的每个桌面 IPC 通道，在这里照样开一份 HTTP 路由，调的是同一批函数、返回值一字不差——
 * 这样不在这台电脑的窗口里的界面（手机网页、连着云上团队的 App、以后浏览器插件里的团队分区）也能用团队。
 * 只做转发，不放业务逻辑。要系统能力的（废纸篓）由入口给，这个模块不碰 electron。
 *
 * 谁能调：现在只认本机原生口令（`http-server` 那一层判）。浏览器插件那把口令不放行——它的允许名单是"默认关"，
 * 插件里还没有团队界面，先不开口子；远程访问的那一类身份到第 3 段再加。
 *
 *   GET    /api/teams                        列团队
 *   POST   /api/teams                        组建（{ found: true }）或按给定的名字 / 章程 / 天花板建
 *   GET    /api/teams/:id                    团队全貌（同设置页）
 *   DELETE /api/teams/:id                    删团队（连它的自动化）
 *   PUT    /api/teams/:id/team-md            改 team.md
 *   POST   /api/teams/:id/status             暂停 / 归档 / 恢复
 *   POST   /api/teams/:id/main               主对话（没有就建）
 *   GET    /api/teams/:id/threads            任务列表
 *   POST   /api/teams/:id/outputs            共享文件夹里的文件
 *   GET    /api/teams/:id/file?rel=          读团队目录里的一个文本文件
 *   GET    /api/teams/:id/library            主人放的资料
 *   PUT    /api/teams/:id/library            传一个文件进资料库（{ name, data: base64, onConflict }）
 *   DELETE /api/teams/:id/library/:name      从资料库拿掉
 *   PUT    /api/teams/:id/memory/:name       改一条团队记忆
 *   DELETE /api/teams/:id/memory/:name       删一条团队记忆
 *   POST   /api/team-threads/:id/stop        停下一条任务
 *   POST   /api/team-threads/:id/resolve     标完成 / 重新打开
 *   POST   /api/usage/by-conversation        按对话的用量
 *   GET    /api/tasks?teamId=                这个团队的自动化
 *   POST   /api/tasks                        给团队加一条自动化
 *   GET    /api/teams/:id/export             整个团队打成一个包（tar.gz；搬回本机用，team-transfer.ts）
 *   GET    /api/events                       事件流（SSE）：团队里有变动、某条对话在后台跑完一轮
 */
import type { IncomingMessage, ServerResponse } from 'http'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { DEFAULT_AGENT_ID } from '../shared/agent-identity'
import { builtinModelNames } from './config-manager'
import { onPeerTurn } from './conversation-peer'
import { removeTeamTasks, scheduleTask } from './scheduler'
import { createTask, listTasks } from './task-store'
import {
  addToTeamLibrary, createTeam, deleteTeam, foundTeam, getTeamDetail, isTeamId, listTeamLibrary, listTeamOutputs, listTeams,
  onTeamChanged, readTeamFile, removeFromTeamLibrary, removeTeamMemoryEntry, saveTeamMemoryEntry, setTeamStatus, writeTeamMd,
  type LibraryConflictChoice
} from './team-store'
import { ensureTeamMain, listTeamThreads, resolveThread, stopTeamWork, stopThread, taskFoldersOf } from './team-threads'
import { readUsageByConversation } from './usage-log'

export interface TeamRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  query: URLSearchParams
  json: (res: ServerResponse, status: number, data: unknown) => void
  /** 读 JSON 请求体（带大小上限）；空体当 {} */
  readJson: () => Promise<Record<string, unknown>>
  /** 给不走 json() 的响应（事件流）补上统一的安全头 */
  applySecurityHeaders: (res: ServerResponse) => void
}

let trash: ((path: string) => Promise<void>) | null = null
/** 入口给"进系统废纸篓"的做法（Electron 的 shell.trashItem）；没给时删改类的路由回 503 */
export function setTeamRouteTrash(fn: ((path: string) => Promise<void>) | null): void {
  trash = fn
}

/** 这条路径归不归这个模块管（http-server 先问这一句，再决定要不要进来） */
export function isTeamRoutePath(pathname: string): boolean {
  return pathname === '/api/teams' || pathname.startsWith('/api/teams/') || pathname.startsWith('/api/team-threads/')
    || pathname === '/api/usage/by-conversation' || pathname === '/api/tasks' || pathname === '/api/events'
}

const segment = (value: string): string | null => {
  try { return decodeURIComponent(value) } catch { return null }
}
const text = (value: unknown): string => typeof value === 'string' ? value : ''
const channelOf = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined

/** 返回 true = 已经应答；false = 这条路径不认识（由 http-server 接着走到 404） */
export async function handleTeamRoute(ctx: TeamRouteContext): Promise<boolean> {
  const { req, res, pathname, query, json } = ctx
  const method = req.method || 'GET'

  if (pathname === '/api/events' && method === 'GET') {
    ctx.applySecurityHeaders(res)
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
    const send = (data: unknown): void => { if (!res.destroyed) { try { res.write(`data: ${JSON.stringify(data)}\n\n`) } catch { /* 连接正在关 */ } } }
    const offTeam = onTeamChanged(teamId => send({ type: 'team-changed', teamId }))
    const offPeer = onPeerTurn((conversationId, from) => send({ type: 'peer-turn', conversationId, from }))
    // 长时间没有事件时连接会被中间层当成空闲掐掉：隔一会儿写一行注释
    const ping = setInterval(() => { if (!res.destroyed) { try { res.write(': ping\n\n') } catch { /* 连接正在关 */ } } }, 12_000)
    req.on('close', () => { clearInterval(ping); offTeam(); offPeer() })
    send({ type: 'hello' })
    return true
  }

  if (pathname === '/api/usage/by-conversation' && method === 'POST') {
    const ids = (await ctx.readJson()).ids
    json(res, 200, await readUsageByConversation(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').slice(0, 500) : [], builtinModelNames()))
    return true
  }

  if (pathname === '/api/tasks') {
    if (method === 'GET') {
      // 只给按团队查：别的自动化（个人的、Pal 的）不走这个口
      const teamId = query.get('teamId') || ''
      json(res, 200, isTeamId(teamId) ? listTasks({ teamId }) : [])
      return true
    }
    if (method === 'POST') {
      const data = await ctx.readJson()
      if (!isTeamId(data.teamId)) { json(res, 400, { error: '只能给已有的项目加自动化' }); return true }
      const task = createTask({ ...data, role: text(data.role) || DEFAULT_AGENT_ID } as Parameters<typeof createTask>[0])
      scheduleTask(task)
      json(res, 200, task)
      return true
    }
    return false
  }

  const threadMatch = pathname.match(/^\/api\/team-threads\/([^/]+)\/(stop|resolve)$/)
  if (threadMatch && method === 'POST') {
    const threadId = segment(threadMatch[1])
    if (!threadId) { json(res, 400, { error: 'Invalid thread id' }); return true }
    if (threadMatch[2] === 'stop') json(res, 200, { ok: stopThread(threadId) })
    else json(res, 200, { ok: await resolveThread(threadId, (await ctx.readJson()).resolved !== false) })
    return true
  }

  if (pathname === '/api/teams') {
    if (method === 'GET') { json(res, 200, listTeams()); return true }
    if (method === 'POST') {
      const data = await ctx.readJson()
      json(res, 200, data.found === true ? foundTeam() : createTeam(data as Parameters<typeof createTeam>[0]))
      return true
    }
    return false
  }

  const teamMatch = pathname.match(/^\/api\/teams\/([^/]+)(?:\/([a-z-]+)(?:\/([^/]+))?)?$/)
  if (!teamMatch) return false
  const id = segment(teamMatch[1])
  const part = teamMatch[2]
  const name = teamMatch[3] === undefined ? undefined : segment(teamMatch[3])
  if (!id || name === null) { json(res, 400, { error: 'Invalid path' }); return true }
  if (!isTeamId(id)) { json(res, 404, { error: '项目不存在' }); return true }
  const needTrash = (): ((path: string) => Promise<void>) | null => {
    if (!trash) json(res, 503, { error: '这台机器上还没接好废纸篓' })
    return trash
  }

  if (!part) {
    if (method === 'GET') {
      const detail = getTeamDetail(id)
      json(res, 200, detail ? { ...detail, tasks: listTasks({ teamId: id }) } : null)
      return true
    }
    if (method === 'DELETE') {
      const ok = await deleteTeam(id, trash ?? undefined)
      if (ok) removeTeamTasks(id)
      json(res, 200, { ok })
      return true
    }
    return false
  }

  if (name === undefined) {
    if (part === 'team-md' && method === 'PUT') {
      writeTeamMd(id, text((await ctx.readJson()).content))
      json(res, 200, { ok: true })
      return true
    }
    if (part === 'status' && method === 'POST') {
      const status = (await ctx.readJson()).status
      const next = status === 'paused' || status === 'archived' ? status : null
      setTeamStatus(id, next)
      json(res, 200, { ok: true, stopped: next ? stopTeamWork(id) : 0 })
      return true
    }
    // 整个团队打成一个包（团队从云上搬回本机时，本机的 App 从这里取；team-transfer.ts）
    if (part === 'export' && method === 'GET') {
      const { exportTeamBundle } = await import('./team-transfer')
      const bundle = await exportTeamBundle(id)
      ctx.applySecurityHeaders(res)
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': bundle.length, 'Cache-Control': 'no-store' })
      res.end(bundle)
      return true
    }
    if (part === 'main' && method === 'POST') {
      json(res, 200, await ensureTeamMain(id, channelOf((await ctx.readJson()).channel)))
      return true
    }
    if (part === 'threads' && method === 'GET') {
      json(res, 200, listTeamThreads(id, channelOf(query.get('channel'))))
      return true
    }
    if (part === 'outputs' && method === 'POST') {
      const body = await ctx.readJson()
      json(res, 200, listTeamOutputs(id, Number(body.sinceMs) || 0, Number(body.untilMs) || Infinity,
        Array.isArray(body.paths) ? body.paths.filter((path): path is string => typeof path === 'string') : [],
        typeof body.within === 'string' ? body.within : undefined, body.outsideTasks === true ? taskFoldersOf(id) : undefined))
      return true
    }
    if (part === 'file' && method === 'GET') {
      json(res, 200, { content: readTeamFile(id, query.get('rel') || '') })
      return true
    }
    if (part === 'library' && method === 'GET') {
      json(res, 200, listTeamLibrary(id))
      return true
    }
    if (part === 'library' && method === 'PUT') {
      const toTrash = needTrash()
      if (!toTrash) return true
      const body = await ctx.readJson()
      const fileName = basename(text(body.name))
      if (!fileName || typeof body.data !== 'string') { json(res, 400, { error: '要给文件名和内容' }); return true }
      const choice: LibraryConflictChoice = body.onConflict === 'replace' || body.onConflict === 'skip' ? body.onConflict : 'keep'
      // 先落到一个临时文件夹里（文件名照原样），再走和桌面同一条"复制进资料库"的路：重名、上限、隐藏文件的规矩都在那边
      const staging = mkdtempSync(join(tmpdir(), 'openpipal-library-upload-'))
      try {
        const source = join(staging, fileName)
        writeFileSync(source, Buffer.from(body.data, 'base64'))
        json(res, 200, await addToTeamLibrary(id, [source], { onConflict: async () => choice, trash: toTrash }))
      } finally {
        rmSync(staging, { recursive: true, force: true })
      }
      return true
    }
    return false
  }

  if (part === 'library' && method === 'DELETE') {
    const toTrash = needTrash()
    if (toTrash) json(res, 200, { ok: await removeFromTeamLibrary(id, name, toTrash) })
    return true
  }
  if (part === 'memory' && method === 'PUT') {
    json(res, 200, { ok: saveTeamMemoryEntry(id, name, text((await ctx.readJson()).content)) })
    return true
  }
  if (part === 'memory' && method === 'DELETE') {
    const toTrash = needTrash()
    if (toTrash) json(res, 200, { ok: await removeTeamMemoryEntry(id, name, toTrash) })
    return true
  }
  return false
}
