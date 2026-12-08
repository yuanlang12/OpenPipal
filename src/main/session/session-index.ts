import path from 'node:path'
import type { ConversationSummary } from '../conversation-store'
import { toJsonValue } from './openpipal-session-events'
import { SecureSessionFileSystem } from './secure-session-filesystem'

export interface SessionIndexEntry {
  summary: ConversationSummary
  sourceModifiedAt: number
  /**
   * 写下这条时，会话主线上有没有「开了头没收口」的操作（上次运行到一半 App 就退了）。
   * true = 有，启动时要给它补一条中断提示；false = 确认没有；没写 = 不知道（升级前的旧索引）。
   *
   * 为什么记在这里：以前启动时要把**每一条**会话打开、整条投影一遍才知道有没有（2026-11-18 实测
   * 300 条会话 0.33s，而且窗口等它），而绝大多数会话早就收口了。会话文件每次追加都会改 mtime、
   * 随后刷新这条索引；索引新鲜（mtime 对得上）时这个标记就是可信的，启动只需要处理标着 true / 不知道的那几条。
   */
  openOperation?: boolean
}
interface SessionIndexFile {
  schema: 1
  entries: SessionIndexEntry[]
}

export interface SessionIndexSource {
  id: string
  modifiedAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseIndex(content: string): SessionIndexFile | null {
  try {
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || value.schema !== 1 || !Array.isArray(value.entries)) return null
    for (const item of value.entries) {
      if (!isRecord(item) || typeof item.sourceModifiedAt !== 'number' || !isRecord(item.summary)) return null
      if (item.openOperation !== undefined && typeof item.openOperation !== 'boolean') return null
      const summary = item.summary
      if (
        typeof summary.id !== 'string' ||
        typeof summary.title !== 'string' ||
        typeof summary.role !== 'string' ||
        typeof summary.createdAt !== 'number' ||
        typeof summary.updatedAt !== 'number' ||
        typeof summary.messageCount !== 'number'
      ) return null
    }
    return value as unknown as SessionIndexFile
  } catch {
    return null
  }
}

/** Rebuildable sidebar projection. JSONL remains the only authoritative state. */
export class SessionIndex {
  readonly path: string
  private tail: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly fileSystem: SecureSessionFileSystem,
    root: string
  ) {
    this.path = path.join(root, 'session-index.json')
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.catch(() => undefined)
    return run
  }

  private async readDirect(): Promise<SessionIndexFile | null> {
    const exists = await this.fileSystem.exists(this.path)
    if (!exists.ok) throw exists.error
    if (!exists.value) return null
    const content = await this.fileSystem.readTextFile(this.path)
    if (!content.ok) throw content.error
    return parseIndex(content.value)
  }

  private async writeDirect(index: SessionIndexFile): Promise<void> {
    const temporary = `${this.path}.tmp`
    const content = `${JSON.stringify(toJsonValue(index))}\n`
    const staged = await this.fileSystem.writeFile(temporary, content)
    if (!staged.ok) throw staged.error
    const published = await this.fileSystem.renameFile(temporary, this.path)
    if (!published.ok) {
      await this.fileSystem.remove(temporary, { force: true })
      throw published.error
    }
  }

  /** 索引和磁盘上的会话文件逐条对得上（数量一致、mtime 一致）才给；否则返回 null，调用方从 JSONL 重建。 */
  readEntriesIfFresh(sources: SessionIndexSource[]): Promise<SessionIndexEntry[] | null> {
    return this.serialize(async () => {
      const index = await this.readDirect()
      if (!index || index.entries.length !== sources.length) return null
      const sourceById = new Map(sources.map((source) => [source.id, source.modifiedAt]))
      if (index.entries.some((entry) => sourceById.get(entry.summary.id) !== entry.sourceModifiedAt)) return null
      return index.entries
    })
  }

  async readIfFresh(sources: SessionIndexSource[]): Promise<ConversationSummary[] | null> {
    return (await this.readEntriesIfFresh(sources))?.map((entry) => entry.summary) ?? null
  }

  /** 把这些会话记成「确认没有未收口的操作」。只改标记，不动摘要和 mtime；索引里没有的 id 忽略。 */
  markOperationsClosed(conversationIds: string[]): Promise<void> {
    if (conversationIds.length === 0) return Promise.resolve()
    return this.serialize(async () => {
      const current = await this.readDirect()
      if (!current) return
      const closed = new Set(conversationIds)
      let changed = false
      const entries = current.entries.map((entry) => {
        if (!closed.has(entry.summary.id) || entry.openOperation === false) return entry
        changed = true
        return { ...entry, openOperation: false }
      })
      if (changed) await this.writeDirect({ schema: 1, entries })
    })
  }

  replace(entries: SessionIndexEntry[]): Promise<void> {
    return this.serialize(() => this.writeDirect({ schema: 1, entries }))
  }

  upsert(entry: SessionIndexEntry): Promise<void> {
    return this.serialize(async () => {
      const current = await this.readDirect() ?? { schema: 1 as const, entries: [] }
      const next = current.entries.filter((item) => item.summary.id !== entry.summary.id)
      next.push(entry)
      await this.writeDirect({ schema: 1, entries: next })
    })
  }

  remove(conversationId: string): Promise<void> {
    return this.serialize(async () => {
      const current = await this.readDirect()
      if (!current) return
      await this.writeDirect({
        schema: 1,
        entries: current.entries.filter((entry) => entry.summary.id !== conversationId),
      })
    })
  }

  async drain(): Promise<void> {
    await this.tail.catch(() => undefined)
  }
}
