import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { classifyToolRisk } from '../../src/main/pi-security'

// 文件工具会剥掉路径前面的 `@`、把 file:// 转成本地路径、把特殊空格折成普通空格再去开文件。
// 安全闸必须按同一个结果判，否则判的是一个路径、开的是另一个。
describe('security gate sees the path the file tool will open', () => {
  const key = path.join(os.homedir(), '.ssh', 'id_rsa')
  const scope = { workingDir: path.join(os.homedir(), 'Documents') }

  it.each([
    ['plain', key],
    ['@ prefix', `@${key}`],
    ['@ + tilde', '@~/.ssh/id_rsa'],
    ['file URL', pathToFileURL(key).href],
    ['@ + file URL', `@${pathToFileURL(key).href}`]
  ])('read of an SSH key is risky: %s', (_label, requested) => {
    expect(classifyToolRisk('read', { path: requested }, scope).level).toBe('risky')
  })

  it('write under LaunchAgents stays risky with an @ prefix', () => {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'x.plist')
    const plain = classifyToolRisk('write', { path: plist, content: '' }, scope).level
    expect(classifyToolRisk('write', { path: `@${plist}`, content: '' }, scope).level).toBe(plain)
  })
})
