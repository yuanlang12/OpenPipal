import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REMOTE_AUTH_HEADER,
  RemoteAccessGate,
  generatePasscode,
  hashPasscode,
  normalizePasscode,
  readRemoteAccessConfig,
  buildRemoteAccessFile
} from '../../src/main/remote-access'
import { isRemoteRouteAllowed, isStrictLoopbackHost } from '../../src/main/local-http-auth'
import { getCredentialReadDenyPaths, getRemoteAccessPath } from '../../src/main/credential-paths'

const dirs: string[] = []
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'op-remote-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

async function gateFor(passcode: string, options: ConstructorParameters<typeof RemoteAccessGate>[1] = {}, host?: string): Promise<RemoteAccessGate> {
  const { salt, hash } = await hashPasscode(passcode)
  return new RemoteAccessGate({ port: 3032, salt, hash, ...(host ? { host } : {}) }, options)
}

describe('remote access passcode', () => {
  it('generates 16 unambiguous characters in four groups', () => {
    const code = generatePasscode()
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
    expect(generatePasscode()).not.toBe(code)
  })

  it('forgives spacing, case and look-alike letters', () => {
    expect(normalizePasscode(' 7k2m-qx9d 4trb-hn3w ')).toBe('7K2MQX9D4TRBHN3W')
    expect(normalizePasscode('O0Il')).toBe('0011')
  })

  it('the file carries only a salted hash, and reads back with the pinned Host', async () => {
    const file = join(tempDir(), 'remote-access.json')
    const raw = await buildRemoteAccessFile('7K2M-QX9D-4TRB-HN3W', 3032, '3032-ABC.e2b.app')
    expect(raw).not.toContain('7K2M')
    writeFileSync(file, raw)
    expect(readRemoteAccessConfig(file)).toMatchObject({ port: 3032, host: '3032-abc.e2b.app' })
  })

  it('treats a missing or broken file as switched off', () => {
    const dir = tempDir()
    expect(readRemoteAccessConfig(join(dir, 'none.json'))).toBeNull()
    writeFileSync(join(dir, 'bad.json'), '{ "port": 0, "salt": "a", "hash": "b" }')
    expect(readRemoteAccessConfig(join(dir, 'bad.json'))).toBeNull()
    writeFileSync(join(dir, 'junk.json'), 'not json')
    expect(readRemoteAccessConfig(join(dir, 'junk.json'))).toBeNull()
  })

  it('is on the credential deny list (models can neither read it nor plant their own passcode)', () => {
    expect(getCredentialReadDenyPaths()).toContain(getRemoteAccessPath())
  })
})

describe('RemoteAccessGate', () => {
  it('swaps the right passcode for a session token sent in a header', async () => {
    const gate = await gateFor('7K2M-QX9D-4TRB-HN3W')
    expect(gate.authenticate({})).toBe(false)
    const login = await gate.login('7k2m qx9d 4trb hn3w')
    expect(login.ok).toBe(true)
    if (!login.ok) return
    expect(gate.authenticate({ [REMOTE_AUTH_HEADER]: login.token })).toBe(true)
    expect(gate.authenticate({ [REMOTE_AUTH_HEADER]: login.token.slice(0, -1) + (login.token.endsWith('A') ? 'B' : 'A') })).toBe(false)
  })

  it('rejects wrong passcodes and makes repeated guessing wait longer each time', async () => {
    let now = 1_000_000
    const gate = await gateFor('7K2M-QX9D-4TRB-HN3W', { now: () => now, freeFailures: 2 })
    expect(await gate.login('nope')).toEqual({ ok: false, status: 401 })
    expect(await gate.login(undefined)).toEqual({ ok: false, status: 401 })
    expect(await gate.login('nope')).toEqual({ ok: false, status: 429, retryAfterMs: 1000 })
    // 锁着的时候连对的口令也不收
    expect((await gate.login('7K2M-QX9D-4TRB-HN3W')).ok).toBe(false)
    now += 1000
    expect(await gate.login('nope')).toEqual({ ok: false, status: 429, retryAfterMs: 2000 })
    now += 2000
    expect((await gate.login('7K2M-QX9D-4TRB-HN3W')).ok).toBe(true)
    // 进门之后计数清零
    expect(await gate.login('nope')).toEqual({ ok: false, status: 401 })
  })

  it('makes parallel guesses queue up, so a burst cannot slip past the wait', async () => {
    const gate = await gateFor('7K2M-QX9D-4TRB-HN3W', { freeFailures: 2 })
    const results = await Promise.all(Array.from({ length: 6 }, () => gate.login('nope')))
    expect(results.map(r => r.ok ? 200 : r.status)).toEqual([401, 401, 429, 429, 429, 429])
  })

  it('expires sessions and caps how many stay open', async () => {
    let now = 0
    const gate = await gateFor('7K2M-QX9D-4TRB-HN3W', { now: () => now, sessionTtlMs: 1000, maxSessions: 2 })
    const first = await gate.login('7K2M-QX9D-4TRB-HN3W')
    const second = await gate.login('7K2M-QX9D-4TRB-HN3W')
    const third = await gate.login('7K2M-QX9D-4TRB-HN3W')
    if (!first.ok || !second.ok || !third.ok) throw new Error('login failed')
    expect(gate.authenticate({ [REMOTE_AUTH_HEADER]: first.token })).toBe(false)
    expect(gate.authenticate({ [REMOTE_AUTH_HEADER]: third.token })).toBe(true)
    now = 1000
    expect(gate.authenticate({ [REMOTE_AUTH_HEADER]: third.token })).toBe(false)
  })

  it('pins the Host only when the config names one', async () => {
    expect((await gateFor('x')).hostAllowed('anything.example')).toBe(true)
    const pinned = await gateFor('x', {}, '3032-abc.e2b.app')
    expect(pinned.hostAllowed('3032-ABC.e2b.app')).toBe(true)
    expect(pinned.hostAllowed('127.0.0.1:3032')).toBe(false)
    expect(pinned.hostAllowed(undefined)).toBe(false)
  })
})

describe('E2B 公开地址转进来的请求（2026-11-16 实测）', () => {
  // E2B 会把听 127.0.0.1 的端口也转到公开地址，转进来的连接来自 127.0.0.1、Host 是 `<端口>-<机器 id>.e2b.app`。
  // 本机端口挡住它们的只有 Host 这一道（代理不许改 Host：改了直接 503）。所以：
  it('本机端口不认公开地址的 Host', () => {
    expect(isStrictLoopbackHost('3031-i3d2n8oq9j61trnfjaeo0.e2b.app', 3031)).toBe(false)
    expect(isStrictLoopbackHost('127.0.0.1:3031', 3031)).toBe(true)
  })

  it('建云电脑时不许设 maskRequestHost（它会把 Host 改成 localhost:端口，公开地址的请求就像本机来的了）', () => {
    const files = (readdirSync('src/main', { recursive: true }) as string[]).filter(name => name.endsWith('.ts'))
    expect(files.length).toBeGreaterThan(100)
    for (const file of files) {
      expect(readFileSync(join('src/main', file), 'utf8'), file).not.toMatch(/maskRequestHost|mask_request_host/)
    }
  })
})

describe('remote route scope', () => {
  it('adds team routes, keeps chat and conversations, drops extension-only routes, stays closed by default', () => {
    expect(isRemoteRouteAllowed('GET', '/api/teams', true)).toBe(true)
    expect(isRemoteRouteAllowed('POST', '/chat/stream', false)).toBe(true)
    expect(isRemoteRouteAllowed('GET', '/api/conversations/abc/messages', false)).toBe(true)
    expect(isRemoteRouteAllowed('POST', '/api/permission', false)).toBe(true)
    expect(isRemoteRouteAllowed('POST', '/context', false)).toBe(false)
    expect(isRemoteRouteAllowed('POST', '/extension/register', false)).toBe(false)
    expect(isRemoteRouteAllowed('GET', '/settings/apps', false)).toBe(false)
    expect(isRemoteRouteAllowed('GET', '/api/acp/events', false)).toBe(false)
    expect(isRemoteRouteAllowed('POST', '/api/acp/sessions/x/mcp', false)).toBe(false)
    expect(isRemoteRouteAllowed('GET', '/api/some-new-route', false)).toBe(false)
  })
})
