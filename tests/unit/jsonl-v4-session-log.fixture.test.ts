/**
 * Read compatibility with bytes Pi 0.84.4 actually wrote, independent of that
 * library (it leaves pi-agent-core in Pi 1.0).
 *
 * tests/fixtures/session-v4/written-by-pi-0.84.4.jsonl was produced once by
 * Pi 0.84.4's JsonlSessionRepo making the calls PiV4JsonlSessionStore made
 * (append, tool message, regeneration branch, streaming update, two product
 * snapshots, renames, one unfinished run); only the header's temp `cwd` was
 * replaced with a neutral path. The .projection.json next to it is what the
 * projector produced from Pi's own Session on that file.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PiV4JsonlSessionStore } from '../../src/main/session'

const FIXTURE = path.resolve('tests/fixtures/session-v4/written-by-pi-0.84.4.jsonl')
const EXPECTED = JSON.parse(fs.readFileSync(path.resolve('tests/fixtures/session-v4/written-by-pi-0.84.4.projection.json'), 'utf8'))

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

/** Place the fixture where the store looks for sessions: logs/--<namespace cwd>--/. */
function installFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-v4-fixture-'))
  roots.push(root)
  const cwd = path.join(root, 'openpipal')
  const directory = path.join(root, 'logs', `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`)
  fs.mkdirSync(directory, { recursive: true })
  fs.copyFileSync(FIXTURE, path.join(directory, '2024-10-27T03-33-20-000Z_fixture-conversation.jsonl'))
  return root
}

describe('JSONL v4 files written by Pi 0.84.4', () => {
  it('open with the projection Pi itself produced', async () => {
    const root = installFixture()
    const store = new PiV4JsonlSessionStore({ root })
    expect(await store.list()).toMatchObject([{ id: 'fixture-conversation', title: '登录页 500', messageCount: 2 }])
    expect(await store.project('fixture-conversation')).toEqual(EXPECTED.projection)
  })

  it('keep accepting appends, and the unfinished run is closed once on restart', async () => {
    const root = installFixture()
    const store = new PiV4JsonlSessionStore({ root })
    expect(await store.recoverInterruptedOperation('fixture-conversation')).toBe(true)
    expect(await store.recoverInterruptedOperation('fixture-conversation')).toBe(false)
    await store.appendMessages('fixture-conversation', [{ id: 'u2', role: 'user', content: '谢谢', timestamp: 1730000009000 }])
    await store.drain()

    const reopened = await new PiV4JsonlSessionStore({ root }).project('fixture-conversation')
    expect(reopened?.messages.map((item) => item.id)).toEqual([
      ...EXPECTED.projection.messages.map((item: { id: string }) => item.id),
      `runtime-interrupted-${EXPECTED.openOperations[0]}`,
      'u2',
    ])
  })
})
