/**
 * Oracle tests: OpenPipal's own JSONL v4 reader/writer against Pi 0.84.4's
 * JsonlSessionRepo, the implementation that wrote every existing user file.
 *
 * - files the old library wrote must project identically through ours;
 * - files we write must load in the old library (rollback safety) and project
 *   identically there;
 * - for the same operations both writers must emit the same lines (same keys,
 *   same order) once ids and clocks are normalised;
 * - torn / unterminated / schema-broken tails must be handled the same way.
 *
 * The old library is the dev-only alias `pi-agent-core-0844` (npm:@earendil-works/pi-agent-core@0.84.4);
 * without it the suite skips itself.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Conversation, StoredMessage } from '../../src/main/conversation-store'
import {
  OPENPIPAL_MESSAGE_EVENT,
  OPENPIPAL_PRODUCT_SNAPSHOT,
  OPENPIPAL_SESSION_SCHEMA,
  PiV4JsonlSessionStore,
  SecureSessionFileSystem,
  V4SessionRepo,
  projectConversation,
  projectMessageBranch,
  toJsonValue,
  type ProjectableSession,
  type SessionEntry,
} from '../../src/main/session'

const legacy = await import('pi-agent-core-0844').catch(() => ({})) as Record<string, any>
const LegacyRepo = legacy.JsonlSessionRepo as (new (options: { fs: unknown; sessionsRoot: string }) => any) | undefined

const roots: string[] = []
function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-v4-oracle-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function legacyRepo(root: string) {
  return new LegacyRepo!({ fs: new SecureSessionFileSystem(root), sessionsRoot: path.join(root, 'logs') })
}

/** Pi's old Session read through the same narrow surface our projector uses. */
async function legacyProjectable(session: any): Promise<ProjectableSession> {
  const metadata = await session.getMetadata()
  const branches: Record<string, SessionEntry[]> = {}
  for (const { lane } of await session.getLanes()) {
    branches[lane] = await (lane === 'main' ? session : session.view(lane)).findEntriesOnBranch({ order: 'oldestFirst' })
  }
  return {
    getMetadata: () => metadata,
    branch: (lane) => {
      if (!branches[lane]) throw new Error(`Lane not found: ${lane}`)
      return branches[lane]
    },
    latestOnBranch: (lane, customType) => [...(branches[lane] ?? [])].reverse()
      .find((entry) => entry.type === 'custom' && entry.customType === customType),
  }
}

async function openLegacy(root: string, id: string) {
  const repo = legacyRepo(root)
  const metadata = (await repo.list({ cwd: path.join(root, 'openpipal') })).find((item: any) => item.id === id)
  expect(metadata, `old library lists ${id}`).toBeTruthy()
  return repo.open(metadata)
}

function message(id: string, role: StoredMessage['role'], content: string, timestamp: number): StoredMessage {
  return { id, role, content, timestamp }
}

function header(id: string) {
  return {
    openpipalSchema: OPENPIPAL_SESSION_SCHEMA,
    conversationId: id,
    createdBy: 'test',
    initialRole: 'design',
    initialTitle: '旧库写的会话',
    initialCreatedAt: 100,
    initialAgentId: 'design-agent',
    initialWorkspaceId: 'workspace-a',
    initialAgent: 'design',
  }
}

function event(operation: 'append' | 'update', stored: StoredMessage) {
  return toJsonValue({ schema: OPENPIPAL_SESSION_SCHEMA, operation, message: stored })
}

function snapshot(title: string, updatedAt: number) {
  return toJsonValue({ schema: OPENPIPAL_SESSION_SCHEMA, title, role: 'design', agent: 'design', updatedAt })
}

/**
 * Exactly the calls PiV4JsonlSessionStore made on Pi's Session before the
 * swap — append, tail update, regeneration branch, product snapshots, rename,
 * an unfinished run — plus a label fact and a plain `message` entry the store
 * never wrote, so the reader is checked against the format, not just our usage.
 */
async function writeWithLegacy(root: string, id: string): Promise<void> {
  const session = await legacyRepo(root).create({ id, cwd: path.join(root, 'openpipal'), metadata: header(id) })
  await session.createLane('product', null)
  await session.setName('旧库写的会话')
  const user = await session.appendCustomEntry(OPENPIPAL_MESSAGE_EVENT, event('append', message('u1', 'user', '画一张海报', 1)))
  await session.appendCustomEntry(OPENPIPAL_MESSAGE_EVENT, event('append', message('a1', 'assistant', '旧版本', 2)))
  await session.view('product').appendCustomEntry(OPENPIPAL_PRODUCT_SNAPSHOT, snapshot('旧库写的会话', 200))
  await session.moveLane('main', user)
  await session.appendCustomEntry(OPENPIPAL_MESSAGE_EVENT, event('append', message('a2', 'assistant', '新版本（半）', 3)))
  await session.appendCustomEntry(OPENPIPAL_MESSAGE_EVENT, event('update', message('a2', 'assistant', '新版本（完整）', 4)))
  await session.setLabel(user, '书签')
  await session.view('product').appendCustomEntry(OPENPIPAL_PRODUCT_SNAPSHOT, snapshot('改过的标题', 300))
  await session.setName('改过的标题')
  await session.createLane('scratch', null)
  await session.view('scratch').appendMessage({ role: 'user', content: 'not OpenPipal data', timestamp: 5 })
  const finishedRun = session.idGenerator.next()
  await session.appendRecord({ id: finishedRun, type: 'operation_started', lane: 'main', sourceLeafId: null, intent: { kind: 'run', originalPrompt: [], initialMessages: [] } })
  await session.appendRecord({ id: session.idGenerator.next(), type: 'operation_finished', lane: 'main', runId: finishedRun, outcome: 'completed' })
  await session.appendRecord({ id: session.idGenerator.next(), type: 'operation_started', lane: 'main', sourceLeafId: await session.getLeafId(), intent: { kind: 'run', originalPrompt: [], initialMessages: [] } })
}

function jsonlFile(root: string): string {
  const pending = [root]
  while (pending.length > 0) {
    const current = pending.pop()!
    for (const name of fs.readdirSync(current)) {
      const child = path.join(current, name)
      if (fs.lstatSync(child).isDirectory()) pending.push(child)
      else if (name.endsWith('.jsonl')) return child
    }
  }
  throw new Error('no .jsonl under root')
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Replace generated ids with first-seen ordinals and clocks/roots with placeholders; key order is kept. */
function normalizedLines(file: string, root: string): string[] {
  const ids = new Map<string, string>()
  const walk = (value: unknown, key?: string): unknown => {
    if (key === 'timestamp' || key === 'createdAt') return 0
    if (typeof value === 'string') {
      if (UUID.test(value)) {
        if (!ids.has(value)) ids.set(value, `id-${ids.size}`)
        return ids.get(value)
      }
      return value.split(root).join('<root>')
    }
    if (Array.isArray(value)) return value.map((item) => walk(item))
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, walk(item, field)]))
    }
    return value
  }
  return fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.stringify(walk(JSON.parse(line))))
}

describe.skipIf(!LegacyRepo)('JSONL v4 log vs Pi 0.84.4 JsonlSessionRepo (oracle)', () => {
  it('projects files written by the old library identically', async () => {
    const root = makeRoot()
    await writeWithLegacy(root, 'legacy-written')

    const repo = new V4SessionRepo(new SecureSessionFileSystem(root), path.join(root, 'logs'))
    const ours = await repo.open((await repo.list(path.join(root, 'openpipal')))[0])
    const theirs = await openLegacy(root, 'legacy-written')

    const expected = await projectConversation(await legacyProjectable(theirs))
    expect(expected.messages.map((item) => item.content)).toEqual(['画一张海报', '新版本（完整）'])
    expect(expected.title).toBe('改过的标题')
    expect(await projectConversation(ours)).toEqual(expected)
    expect(await projectMessageBranch(ours)).toEqual(await projectMessageBranch(await legacyProjectable(theirs)))
    expect(ours.findOpenOperations('main').map((item) => item.id))
      .toEqual((await theirs.findOpenOperations('main')).map((item: any) => item.id))

    // And through the product store end to end, after a restart.
    expect(await new PiV4JsonlSessionStore({ root }).project('legacy-written')).toEqual(expected)
  })

  it('writes files the old library loads and projects identically', async () => {
    const root = makeRoot()
    const store = new PiV4JsonlSessionStore({ root })
    const conversation: Conversation = {
      id: 'ours-written', title: '我们写的会话', role: 'design', agentId: 'design-agent', workspaceId: 'workspace-a',
      config: { projectName: '项目甲' }, createdAt: 100, updatedAt: 200,
      messages: [message('u1', 'user', '开始', 1), message('a1', 'assistant', '半', 2)],
    }
    await store.create({ conversation, createdBy: 'test' })
    await store.replaceMessages('ours-written', [message('u1', 'user', '开始', 1), message('a1', 'assistant', '完整回答', 3)])
    await store.appendMessages('ours-written', [message('u2', 'user', '再来一张', 4), message('a2', 'assistant', '旧图', 5)])
    await store.replaceMessages('ours-written', [
      message('u1', 'user', '开始', 1), message('a1', 'assistant', '完整回答', 3),
      message('u2', 'user', '再来一张', 4), message('a3', 'assistant', '重新生成的图', 6),
    ])
    await store.updateProduct('ours-written', { title: '新标题', config: { projectName: '项目乙' } })
    const finished = await store.beginOperation('ours-written', 'desktop')
    await store.finishOperation('ours-written', finished!, 'completed')
    const open = await store.beginOperation('ours-written', 'scheduler')
    await store.drain()

    const theirs = await openLegacy(root, 'ours-written')
    const ourProjection = await new PiV4JsonlSessionStore({ root }).project('ours-written')
    expect(await projectConversation(await legacyProjectable(theirs))).toEqual(ourProjection)
    expect(ourProjection?.messages.map((item) => item.id)).toEqual(['u1', 'a1', 'u2', 'a3'])
    expect((await theirs.findOpenOperations('main')).map((item: any) => item.id)).toEqual([open])
    expect(await theirs.getName()).toBe('新标题')
  })

  it('emits the same lines as the old library for the same operations', async () => {
    const run = async (session: {
      createLane(lane: string, at: string | null): Promise<void>
      setName(name: string): Promise<void>
      moveLane(lane: string, to: string | null): Promise<void>
      append(lane: string, customType: string, data: unknown): Promise<string>
      record(record: Record<string, unknown>): Promise<void>
      nextId(): string
    }) => {
      await session.createLane('product', null)
      await session.setName('标题')
      const first = await session.append('main', OPENPIPAL_MESSAGE_EVENT, event('append', message('u1', 'user', '一', 1)))
      await session.append('main', OPENPIPAL_MESSAGE_EVENT, event('append', message('a1', 'assistant', '二', 2)))
      await session.append('product', OPENPIPAL_PRODUCT_SNAPSHOT, snapshot('标题', 10))
      await session.moveLane('main', first)
      await session.append('main', OPENPIPAL_MESSAGE_EVENT, event('update', message('a1', 'assistant', '三', 3)))
      const runId = session.nextId()
      await session.record({ id: runId, type: 'operation_started', lane: 'main', sourceLeafId: first, intent: { kind: 'run', originalPrompt: [], initialMessages: [], resumeData: { 'openpipal.runtime': { source: 'desktop' } } } })
      await session.record({ id: session.nextId(), type: 'operation_finished', lane: 'main', runId, outcome: 'failed', error: { code: 'app_restarted', message: 'x' } })
    }

    const oldRoot = makeRoot()
    const old = await legacyRepo(oldRoot).create({ id: 'same-ops', cwd: path.join(oldRoot, 'openpipal'), metadata: header('same-ops') })
    await run({
      createLane: (lane, at) => old.createLane(lane, at),
      setName: (name) => old.setName(name),
      moveLane: (lane, to) => old.moveLane(lane, to),
      append: (lane, customType, data) => (lane === 'main' ? old : old.view(lane)).appendCustomEntry(customType, data),
      record: async (record) => { await old.appendRecord(record) },
      nextId: () => old.idGenerator.next(),
    })

    const newRoot = makeRoot()
    const ours = await new V4SessionRepo(new SecureSessionFileSystem(newRoot), path.join(newRoot, 'logs'))
      .create({ id: 'same-ops', cwd: path.join(newRoot, 'openpipal'), metadata: header('same-ops') as any })
    await run({
      createLane: (lane, at) => ours.createLane(lane, at),
      setName: (name) => ours.setName(name),
      moveLane: (lane, to) => ours.moveLane(lane, to),
      append: (lane, customType, data) => ours.appendCustomEntry(lane, customType, data as any),
      record: (record) => ours.appendRecord(record as any),
      nextId: () => ours.newId(),
    })

    const oldFile = jsonlFile(oldRoot)
    const newFile = jsonlFile(newRoot)
    expect(path.relative(newRoot, newFile).replace(/^logs\/--.*?--\//, '').replace(/^.*_/, ''))
      .toBe(path.relative(oldRoot, oldFile).replace(/^logs\/--.*?--\//, '').replace(/^.*_/, ''))
    expect(normalizedLines(newFile, newRoot)).toEqual(normalizedLines(oldFile, oldRoot))
  })

  it('repairs a torn final line to exactly the acknowledged bytes, like the old library', async () => {
    const root = makeRoot()
    await writeWithLegacy(root, 'torn')
    const file = jsonlFile(root)
    const acknowledged = fs.readFileSync(file, 'utf8')
    fs.appendFileSync(file, '{"kind":"entry","lane":"main","type":"cus', 'utf8')

    const repo = new V4SessionRepo(new SecureSessionFileSystem(root), path.join(root, 'logs'))
    const [metadata] = await repo.list(path.join(root, 'openpipal'))
    const ours = await repo.open(metadata)
    expect(fs.readFileSync(file, 'utf8')).toBe(acknowledged)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(await projectConversation(ours)).toEqual(await projectConversation(await legacyProjectable(await openLegacy(root, 'torn'))))
  })

  it('terminates a complete but unterminated final line instead of dropping it', async () => {
    const root = makeRoot()
    await writeWithLegacy(root, 'unterminated')
    const file = jsonlFile(root)
    const complete = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, complete.slice(0, -1), 'utf8')

    const repo = new V4SessionRepo(new SecureSessionFileSystem(root), path.join(root, 'logs'))
    const ours = await repo.open((await repo.list(path.join(root, 'openpipal')))[0])
    expect(fs.readFileSync(file, 'utf8')).toBe(complete)
    expect(ours.findOpenOperations('main')).toHaveLength(1)
  })

  it('rejects the same broken files the old library rejects', async () => {
    const cases: Array<[string, (lines: string[]) => string[]]> = [
      ['schema-broken final line', (lines) => [...lines, '{"kind":"entry","seq":999}']],
      ['broken line in the middle', (lines) => [lines[0], lines[1], '{not json', ...lines.slice(3)]],
      ['sequence gap', (lines) => [...lines.slice(0, 3), ...lines.slice(4)]],
      ['unsupported version', (lines) => [lines[0].replace('"version":4', '"version":5'), ...lines.slice(1)]],
      ['entry that does not chain to its lane', (lines) => [...lines, JSON.stringify({
        kind: 'entry', lane: 'main', type: 'custom', id: 'stray', customType: 'x', data: null,
        parentId: null, seq: lines.length, timestamp: 1,
      })]],
    ]
    for (const [label, corrupt] of cases) {
      const root = makeRoot()
      await writeWithLegacy(root, 'broken')
      const file = jsonlFile(root)
      fs.writeFileSync(file, `${corrupt(fs.readFileSync(file, 'utf8').trimEnd().split('\n')).join('\n')}\n`, 'utf8')

      const oldRepo = legacyRepo(root)
      const oldList = await oldRepo.list({ cwd: path.join(root, 'openpipal') })
      const repo = new V4SessionRepo(new SecureSessionFileSystem(root), path.join(root, 'logs'))
      const ourList = await repo.list(path.join(root, 'openpipal'))
      expect(ourList.map((item) => item.id), label).toEqual(oldList.map((item: any) => item.id))
      if (oldList.length === 0) continue
      await expect(oldRepo.open(oldList[0]), label).rejects.toThrow()
      await expect(repo.open(ourList[0]), label).rejects.toThrow(/Invalid JSONL v4 session .*line \d+/)
    }
  })
})
