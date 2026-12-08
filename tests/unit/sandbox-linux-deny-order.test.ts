/**
 * Linux 上拒读和拒写撞在同一条路径时，真文件会被只读挂回来、读得到（SRT 0.0.44 的挂载顺序，见 sandbox-manager.ts denyWriteForPlatform）。
 * 2026-11-16 在 E2B 的 Ubuntu 上实测撞到：沙箱里的命令读到了 App 的配置文件和本机令牌。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { denyWriteForPlatform } from '../../src/main/sandbox-manager'

const CONFIG = '/home/u/data/config.json'
const TOKEN = '/home/u/data/acp-mcp.token'
const NOT_YET = '/home/u/data/config.json.bak'
const HOOKS = '/**/.git/hooks/*'
const ENV_GLOB = '/**/.[eE][nN][vV]*'
const WALL = '/home/u/data/agents/other-pal'
const denyRead = ['/home/u/.ssh', CONFIG, TOKEN, NOT_YET, ENV_GLOB, WALL]
const denyWrite = [HOOKS, CONFIG, TOKEN, NOT_YET, ENV_GLOB, WALL, '/home/u/data/teams/t1/team.md']
const exists = (target: string): boolean => target !== NOT_YET

describe('Linux：同一条路径不同时放进拒读和拒写', () => {
  it('已经存在、又在拒读里的路径从拒写里拿掉；还不存在的、只在拒写里的、带通配的都照留', () => {
    expect(denyWriteForPlatform(denyWrite, denyRead, 'linux', exists)).toEqual([HOOKS, NOT_YET, ENV_GLOB, '/home/u/data/teams/t1/team.md'])
    // 通配条目不去问"在不在"（它不是一个文件）：照留，库在 Linux 上对拒写的通配本来就跳过
    const asked: string[] = []
    expect(denyWriteForPlatform([ENV_GLOB], [ENV_GLOB], 'linux', target => { asked.push(target); return true })).toEqual([ENV_GLOB])
    expect(asked).toEqual([])
  })

  it('macOS 和 Windows 一条都不动（Seatbelt 是规则，两张表都要）', () => {
    expect(denyWriteForPlatform(denyWrite, denyRead, 'darwin', exists)).toBe(denyWrite)
    expect(denyWriteForPlatform(denyWrite, denyRead, 'win32', exists)).toBe(denyWrite)
  })

  it('配置真的过了这一道', () => {
    const source = readFileSync('src/main/sandbox-manager.ts', 'utf8')
    expect(source).toContain('denyWrite: denyWriteForPlatform([')
    expect(source).toContain('], denyRead),')
  })
})
