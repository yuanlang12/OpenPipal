import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { JsonObject, JsonValue } from './openpipal-session-events'
import type { SecureSessionFileSystem } from './secure-session-filesystem'

/**
 * OpenPipal's own reader/writer for the JSONL "v4" session files that user
 * history already lives in (format introduced by Pi 0.84; Pi 1.0 dropped the
 * implementation, so we own it now).
 *
 * One JSON object per line:
 *   line 1   {"kind":"header","version":4,"id","createdAt","cwd","metadata"}
 *   then mutations numbered by a consecutive `seq` starting at 1:
 *   entry    {"kind":"entry","lane"?,"type","id",...,"parentId","seq","timestamp"}
 *   record   {"kind":"record","id","type","lane",...,"seq","timestamp"}
 *   lane     {"kind":"lane","seq","lane","leafId"}      lane pointer moved/created
 *   fact     {"kind":"fact","seq","fact":"name"|"label",...}
 *
 * Entries form a tree through `parentId`; a lane is a named pointer to a leaf,
 * and appending on a lane chains to that leaf. `main` always exists.
 *
 * Rollback safety: files written here must stay loadable by Pi 0.84.4, so the
 * writer emits the same keys in the same order and only shapes that reader
 * accepts; the reader accepts everything that version wrote.
 *
 * Callers serialize work per session (PiV4JsonlSessionStore does); appends are
 * additionally chained here so seq numbers can never interleave.
 */

const ENTRY_TYPES = new Set([
  'message', 'model_change', 'thinking_level_change', 'active_tools_change',
  'compaction', 'branch_summary', 'custom',
])
const RECORD_TYPES = new Set([
  'operation_started', 'abort_requested', 'operation_finished', 'step_attempt',
  'tool_started', 'queue_enqueued', 'queue_cancelled', 'write_deferred', 'usage',
])
const OPERATION_KINDS = new Set(['run', 'compaction', 'navigation'])
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

export interface SessionLogMetadata {
  id: string
  createdAt: number
  cwd: string
  path: string
  modifiedAt: number
  metadata?: JsonObject
}

export interface SessionEntry {
  type: string
  id: string
  parentId: string | null
  seq: number
  timestamp: number
  customType?: string
  data?: JsonValue
  [field: string]: unknown
}

interface SessionRecord {
  id: string
  type: string
  lane: string
  seq: number
  timestamp: number
  [field: string]: unknown
}

/** The only records OpenPipal writes. */
export type NewSessionRecord =
  | { id: string; type: 'operation_started'; lane: string; sourceLeafId: string | null; intent: { kind: 'run' } & JsonObject }
  | { id: string; type: 'operation_finished'; lane: string; runId: string; outcome: string; error?: { code: string; message: string } }

type Mutation =
  | { kind: 'entry'; lane?: string; entry: SessionEntry }
  | { kind: 'record'; record: SessionRecord }
  | { kind: 'lane'; seq: number; lane: string; leafId: string | null }
  | { kind: 'fact'; seq: number; fact: 'name'; name?: string }
  | { kind: 'fact'; seq: number; fact: 'label'; targetId: string; label?: string }

/** A line that is not a JSON object at all (syntax) vs. one with the wrong shape (schema). */
class DecodeError extends Error {
  constructor(readonly kind: 'syntax' | 'schema', message: string) {
    super(message)
  }
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: Error }, message: string): T {
  if (!result.ok) throw Object.assign(new Error(`${message}: ${result.error.message}`), { cause: result.error })
  return result.value
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseObject(line: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new DecodeError('syntax', 'is not valid JSON')
  }
  if (!isObject(value)) throw new DecodeError('schema', 'is not a JSON object')
  return value
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new DecodeError('schema', `has invalid ${field}`)
  return value
}

function requireTimestamp(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new DecodeError('schema', 'has invalid timestamp')
  return value as number
}

function requireNullableId(value: unknown, field: string): string | null {
  if (value !== null && typeof value !== 'string') throw new DecodeError('schema', `has invalid ${field}`)
  return value
}

function decodeHeader(line: string): Omit<SessionLogMetadata, 'path' | 'modifiedAt'> {
  const value = parseObject(line)
  if (value.kind !== 'header') throw new DecodeError('schema', 'is not a header')
  if (value.version !== 4) throw new DecodeError('schema', 'has unsupported session version')
  if (value.metadata !== undefined && !isObject(value.metadata)) throw new DecodeError('schema', 'has invalid metadata')
  return {
    id: requireString(value.id, 'id'),
    createdAt: requireTimestamp(value.createdAt),
    cwd: requireString(value.cwd, 'cwd'),
    ...(value.metadata === undefined ? {} : { metadata: value.metadata as JsonObject }),
  }
}

function decodeMutation(line: string): Mutation {
  const value = parseObject(line)
  const seq = value.seq
  if (!Number.isSafeInteger(seq) || (seq as number) <= 0) throw new DecodeError('schema', 'has invalid seq')
  switch (value.kind) {
    case 'entry': {
      const lane = value.lane === undefined ? undefined : requireString(value.lane, 'lane')
      const type = requireString(value.type, 'entry type')
      if (!ENTRY_TYPES.has(type)) throw new DecodeError('schema', `has unknown entry type ${type}`)
      if (type === 'custom') requireString(value.customType, 'customType')
      const { kind: _kind, lane: _lane, ...fields } = value
      const entry: SessionEntry = {
        ...fields,
        id: requireString(value.id, 'id'),
        type,
        parentId: requireNullableId(value.parentId, 'parentId'),
        seq: seq as number,
        timestamp: requireTimestamp(value.timestamp),
      }
      return lane === undefined ? { kind: 'entry', entry } : { kind: 'entry', lane, entry }
    }
    case 'record': {
      const type = requireString(value.type, 'record type')
      if (!RECORD_TYPES.has(type)) throw new DecodeError('schema', `has unknown record type ${type}`)
      if (type === 'operation_started') {
        if (!isObject(value.intent)) throw new DecodeError('schema', 'has invalid intent')
        const operationKind = requireString(value.intent.kind, 'operation kind')
        if (!OPERATION_KINDS.has(operationKind)) throw new DecodeError('schema', `has unknown operation kind ${operationKind}`)
      }
      if (type === 'operation_finished') requireString(value.runId, 'runId')
      const { kind: _kind, ...fields } = value
      return {
        kind: 'record',
        record: {
          ...fields,
          id: requireString(value.id, 'id'),
          lane: requireString(value.lane, 'lane'),
          type,
          seq: seq as number,
          timestamp: requireTimestamp(value.timestamp),
        },
      }
    }
    case 'lane':
      return { kind: 'lane', seq: seq as number, lane: requireString(value.lane, 'lane'), leafId: requireNullableId(value.leafId, 'leafId') }
    case 'fact':
      if (value.fact === 'name') {
        if (value.name !== undefined && typeof value.name !== 'string') throw new DecodeError('schema', 'has invalid name')
        return { kind: 'fact', seq: seq as number, fact: 'name', name: value.name }
      }
      if (value.fact === 'label') {
        if (value.label !== undefined && typeof value.label !== 'string') throw new DecodeError('schema', 'has invalid label')
        return { kind: 'fact', seq: seq as number, fact: 'label', targetId: requireString(value.targetId, 'targetId'), label: value.label }
      }
      throw new DecodeError('schema', 'has unknown fact type')
    default:
      throw new DecodeError('schema', 'has unknown mutation kind')
  }
}

function encodeMutation(mutation: Mutation): string {
  switch (mutation.kind) {
    case 'entry': return `${JSON.stringify({ kind: 'entry', lane: mutation.lane, ...mutation.entry })}\n`
    case 'record': return `${JSON.stringify({ kind: 'record', ...mutation.record })}\n`
    default: return `${JSON.stringify(mutation)}\n`
  }
}

function seqOf(mutation: Mutation): number {
  if (mutation.kind === 'entry') return mutation.entry.seq
  if (mutation.kind === 'record') return mutation.record.seq
  return mutation.seq
}

export class V4SessionLog {
  private seq = 0
  private readonly usedIds = new Set<string>()
  private readonly entries = new Map<string, SessionEntry>()
  private readonly lanes = new Map<string, string | null>([['main', null]])
  /** lane → runId → operation_started record, in start order */
  private readonly openOperations = new Map<string, Map<string, SessionRecord>>()
  private tail: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly fs: SecureSessionFileSystem,
    private readonly meta: SessionLogMetadata
  ) {}

  getMetadata(): SessionLogMetadata {
    return structuredClone(this.meta)
  }

  newId(): string {
    return randomUUID()
  }

  leafOf(lane: string): string | null {
    const leaf = this.lanes.get(lane)
    if (leaf === undefined) throw new Error(`Lane not found: ${lane}`)
    return leaf
  }

  /** Unfinished operations on a lane, newest first. */
  findOpenOperations(lane: string): Array<{ id: string }> {
    const open = this.openOperations.get(lane)
    return open ? Array.from(open.values()).reverse().map((record) => structuredClone(record)) : []
  }

  /** Entries from the root to the lane's current leaf. */
  branch(lane: string): SessionEntry[] {
    return this.walkToRoot(this.leafOf(lane)).reverse()
  }

  /** Newest custom entry of one type on the lane's current branch. */
  latestOnBranch(lane: string, customType: string): SessionEntry | undefined {
    return this.walkToRoot(this.leafOf(lane))
      .find((entry) => entry.type === 'custom' && entry.customType === customType)
  }

  createLane(lane: string, at: string | null): Promise<void> {
    return this.commit(() => {
      if (this.lanes.has(lane)) throw new Error(`Lane already exists: ${lane}`)
      return { kind: 'lane', seq: this.seq + 1, lane, leafId: at }
    })
  }

  moveLane(lane: string, to: string | null): Promise<void> {
    return this.commit(() => {
      this.leafOf(lane)
      return { kind: 'lane', seq: this.seq + 1, lane, leafId: to }
    })
  }

  setName(name: string): Promise<void> {
    return this.commit(() => ({ kind: 'fact', seq: this.seq + 1, fact: 'name', name }))
  }

  async appendCustomEntry(lane: string, customType: string, data: JsonValue): Promise<string> {
    const id = this.newId()
    await this.commit(() => ({
      kind: 'entry',
      lane,
      entry: { type: 'custom', id, customType, data, parentId: this.leafOf(lane), seq: this.seq + 1, timestamp: Date.now() },
    }))
    return id
  }

  appendRecord(record: NewSessionRecord): Promise<void> {
    return this.commit(() => {
      const open = this.findOpenOperations(record.lane)[0]
      if (record.type === 'operation_started' && open) {
        throw new Error(`Lane ${record.lane} already has an open operation ${open.id}`)
      }
      return { kind: 'record', record: { ...structuredClone(record), seq: this.seq + 1, timestamp: Date.now() } }
    })
  }

  /** Build → validate → append to disk → apply. Memory only changes after the line is durable. */
  private commit(build: () => Mutation): Promise<void> {
    const run = this.tail.then(async () => {
      const mutation = build()
      this.validate(mutation)
      unwrap(await this.fs.appendFile(this.meta.path, encodeMutation(mutation)), `Failed to append session ${this.meta.path}`)
      this.apply(mutation)
    })
    this.tail = run.catch(() => undefined)
    return run
  }

  /** Format invariants Pi 0.84.4 enforced on load; enforced here on load and before every append. */
  validate(mutation: Mutation): void {
    const seq = seqOf(mutation)
    if (seq !== this.seq + 1) throw new Error(`has non-consecutive seq ${seq}`)
    switch (mutation.kind) {
      case 'entry': {
        const { entry, lane } = mutation
        if (this.usedIds.has(entry.id)) throw new Error(`contains duplicate id ${entry.id}`)
        if (lane !== undefined) {
          const leaf = this.lanes.get(lane)
          if (leaf === undefined) throw new Error(`references missing lane ${lane}`)
          if (entry.parentId !== leaf) throw new Error('does not chain to the lane leaf')
        }
        if (entry.parentId !== null && !this.entries.has(entry.parentId)) {
          throw new Error(`references missing parent ${entry.parentId}`)
        }
        return
      }
      case 'record':
        if (!this.lanes.has(mutation.record.lane)) throw new Error(`references missing lane ${mutation.record.lane}`)
        if (this.usedIds.has(mutation.record.id)) throw new Error(`contains duplicate id ${mutation.record.id}`)
        return
      case 'lane':
        if (mutation.leafId !== null && !this.entries.has(mutation.leafId)) {
          throw new Error(`references missing lane target ${mutation.leafId}`)
        }
        return
      case 'fact':
        if (mutation.fact === 'label' && !this.entries.has(mutation.targetId)) {
          throw new Error(`references missing label target ${mutation.targetId}`)
        }
    }
  }

  apply(mutation: Mutation): void {
    this.seq = seqOf(mutation)
    switch (mutation.kind) {
      case 'entry':
        this.usedIds.add(mutation.entry.id)
        this.entries.set(mutation.entry.id, mutation.entry)
        if (mutation.lane !== undefined) this.lanes.set(mutation.lane, mutation.entry.id)
        return
      case 'record': {
        const { record } = mutation
        this.usedIds.add(record.id)
        if (record.type === 'operation_started') {
          const open = this.openOperations.get(record.lane) ?? new Map<string, SessionRecord>()
          open.set(record.id, record)
          this.openOperations.set(record.lane, open)
        } else if (record.type === 'operation_finished') {
          this.openOperations.get(record.lane)?.delete(record.runId as string)
        }
        return
      }
      case 'lane':
        this.lanes.set(mutation.lane, mutation.leafId)
        return
      case 'fact':
        // Names and labels are written for Pi compatibility; OpenPipal reads its
        // title from the product lane, so nothing to keep in memory.
        return
    }
  }

  private walkToRoot(start: string | null): SessionEntry[] {
    const chain: SessionEntry[] = []
    const visited = new Set<string>()
    let current = start
    while (current !== null) {
      if (visited.has(current)) throw new Error(`Session branch contains a cycle at ${current}`)
      visited.add(current)
      const entry = this.entries.get(current)
      if (!entry) throw new Error(`Entry not found: ${current}`)
      chain.push(entry)
      current = entry.parentId
    }
    return chain
  }
}

function directoryName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
}

function fileName(createdAt: number, id: string): string {
  return `${new Date(createdAt).toISOString().replace(/[:.]/g, '-')}_${id}.jsonl`
}
/** fileName() 的反向：时间戳那一段里没有下划线，第一个下划线之后到 .jsonl 之前就是 id */
const SESSION_FILE_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)\.jsonl$/

/**
 * Sessions live at `<sessionsRoot>/--<cwd with separators as '-'>--/<ISO time>_<id>.jsonl`,
 * the layout Pi 0.84 used, so existing history is found where it already is.
 */
export class V4SessionRepo {
  private readonly creating = new Set<string>()
  /**
   * 文件头缓存（按路径）。头是建会话时写下的第一行，之后只追加不改，所以读过一次就不用再读。
   * 没有它时每次列会话都要把每个文件打开读一遍头：2026-11-18 实测 300 条会话一次 140ms，
   * 而侧栏每发一句话就要列一次。现在一次列目录就够，只有新出现的文件才读。
   */
  private readonly headers = new Map<string, ReturnType<typeof decodeHeader>>()

  constructor(
    private readonly fs: SecureSessionFileSystem,
    private readonly sessionsRoot: string
  ) {}

  private directory(cwd: string): string {
    return path.join(path.resolve(this.sessionsRoot), directoryName(path.resolve(cwd)))
  }

  /**
   * 只列目录：从文件名（`<时间>_<id>.jsonl`）读出会话 id，带上 mtime，**不打开任何文件**。
   * 给「索引还新不新鲜」这种只需要 id + mtime 的判断用——冷启动时不必为了它把每个文件的头读一遍。
   * 名字不合规的文件不在结果里（调用方会因为条数对不上而退回 list() 那条完整的路）。
   */
  async listFiles(cwd: string): Promise<Array<{ id: string; modifiedAt: number }>> {
    const directory = this.directory(cwd)
    if (!unwrap(await this.fs.exists(directory), `Failed to check sessions directory ${directory}`)) return []
    const found: Array<{ id: string; modifiedAt: number }> = []
    for (const file of unwrap(await this.fs.listDir(directory), `Failed to list sessions directory ${directory}`)) {
      if (file.kind === 'directory' || !file.name.endsWith('.jsonl')) continue
      const id = SESSION_FILE_NAME.exec(file.name)?.[1]
      // 认不出的 .jsonl 也算一条（给一个不可能和真 id 相等的占位），让条数对不上、调用方走完整的路去甄别
      found.push({ id: id && SESSION_ID_PATTERN.test(id) ? id : `\0${file.name}`, modifiedAt: file.mtimeMs })
    }
    return found
  }

  /** Newest first. Files whose first line is not a v4 header are skipped. */
  async list(cwd: string): Promise<SessionLogMetadata[]> {
    const directory = this.directory(cwd)
    if (!unwrap(await this.fs.exists(directory), `Failed to check sessions directory ${directory}`)) return []
    const files = unwrap(await this.fs.listDir(directory), `Failed to list sessions directory ${directory}`)
      .filter((file) => file.kind !== 'directory' && file.name.endsWith('.jsonl'))
    const found: SessionLogMetadata[] = []
    const present = new Set<string>()
    for (const file of files) {
      present.add(file.path)
      let header = this.headers.get(file.path)
      if (!header) {
        const [firstLine] = unwrap(
          await this.fs.readTextLines(file.path, { maxLines: 1 }),
          `Failed to read session header ${file.path}`
        )
        if (!firstLine) continue
        try {
          header = decodeHeader(firstLine)
        } catch (error) {
          if (!(error instanceof DecodeError)) throw error
          continue
        }
        this.headers.set(file.path, header)
      }
      found.push({ ...structuredClone(header), path: file.path, modifiedAt: file.mtimeMs })
    }
    // 文件没了的（删会话）把缓存也清掉，不留一份越攒越多的表
    for (const cachedPath of Array.from(this.headers.keys())) {
      if (cachedPath.startsWith(directory) && !present.has(cachedPath)) this.headers.delete(cachedPath)
    }
    return found.sort((left, right) => right.modifiedAt - left.modifiedAt)
  }

  async create(input: { id: string; cwd: string; metadata: JsonObject }): Promise<V4SessionLog> {
    if (!SESSION_ID_PATTERN.test(input.id)) throw new Error(`Invalid session id: ${input.id}`)
    const cwd = path.resolve(input.cwd)
    // The file name carries a timestamp, so two concurrent creates would both
    // see "no file yet" without this in-process claim.
    const claim = `${cwd}\0${input.id}`
    if (this.creating.has(claim)) throw new Error(`Session already exists: ${input.id}`)
    this.creating.add(claim)
    try {
      const directory = this.directory(cwd)
      if (unwrap(await this.fs.exists(directory), `Failed to check sessions directory ${directory}`)) {
        const files = unwrap(await this.fs.listDir(directory), `Failed to list sessions directory ${directory}`)
        if (files.some((file) => file.kind !== 'directory' && file.name.endsWith(`_${input.id}.jsonl`))) {
          throw new Error(`Session already exists: ${input.id}`)
        }
      }
      const createdAt = Date.now()
      const filePath = path.join(directory, fileName(createdAt, input.id))
      const header = { kind: 'header', version: 4, id: input.id, createdAt, cwd, metadata: input.metadata }
      unwrap(await this.fs.createDir(directory, { recursive: true }), 'Failed to create sessions directory')
      unwrap(await this.fs.writeFile(filePath, `${JSON.stringify(header)}\n`), `Failed to initialize session ${filePath}`)
      const info = unwrap(await this.fs.fileInfo(filePath), `Failed to read session metadata ${filePath}`)
      return new V4SessionLog(this.fs, {
        id: input.id, createdAt, cwd, path: filePath, modifiedAt: info.mtimeMs, metadata: input.metadata,
      })
    } finally {
      this.creating.delete(claim)
    }
  }

  /**
   * Replays the whole file. A final line that is not even JSON is an append
   * that never finished (crash mid-write): the valid prefix is republished
   * atomically. Any other bad line is real corruption and fails loudly.
   */
  async open(metadata: SessionLogMetadata): Promise<V4SessionLog> {
    const file = metadata.path
    if (!unwrap(await this.fs.exists(file), `Failed to check session ${file}`)) {
      throw new Error(`Session not found: ${metadata.id}`)
    }
    const content = unwrap(await this.fs.readTextFile(file), `Failed to read session ${file}`)
    const lines = content.split('\n')
    if (lines.at(-1) === '') lines.pop()
    const invalid = (line: number, reason: string) => new Error(`Invalid JSONL v4 session ${file}: line ${line} ${reason}`)
    if (lines.length === 0 || !lines[0]) throw invalid(1, 'is missing a header')
    let header: Omit<SessionLogMetadata, 'path' | 'modifiedAt'>
    try {
      header = decodeHeader(lines[0])
    } catch (error) {
      throw invalid(1, (error as Error).message)
    }
    if (header.id !== metadata.id) throw new Error(`Session id does not match header: ${metadata.id}`)
    const info = unwrap(await this.fs.fileInfo(file), `Failed to read session metadata ${file}`)
    const log = new V4SessionLog(this.fs, { ...header, path: file, modifiedAt: info.mtimeMs })

    for (let index = 1; index < lines.length; index += 1) {
      let mutation: Mutation
      try {
        mutation = decodeMutation(lines[index])
      } catch (error) {
        if (error instanceof DecodeError && error.kind === 'syntax' && index === lines.length - 1) {
          await this.republish(file, `${lines.slice(0, index).join('\n')}\n`)
          return log
        }
        throw invalid(index + 1, (error as Error).message)
      }
      try {
        log.validate(mutation)
      } catch (error) {
        throw invalid(index + 1, (error as Error).message)
      }
      log.apply(mutation)
    }
    if (!content.endsWith('\n')) {
      unwrap(await this.fs.appendFile(file, '\n'), `Failed to repair unterminated session tail ${file}`)
    }
    return log
  }

  async delete(metadata: SessionLogMetadata): Promise<void> {
    unwrap(await this.fs.remove(metadata.path, { force: true }), `Failed to delete session ${metadata.path}`)
  }

  /** Write a sibling temp file, then rename it over the original (never a half-written log). */
  private async republish(file: string, content: string): Promise<void> {
    const temporary = `${file}.tmp`
    try {
      unwrap(await this.fs.writeFile(temporary, content), `Failed to stage torn-tail repair ${file}`)
      unwrap(await this.fs.renameFile(temporary, file), `Failed to publish staged file ${file}`)
    } catch (error) {
      await this.fs.remove(temporary, { force: true })
      throw error
    }
  }
}
