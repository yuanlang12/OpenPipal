/**
 * 团队话题轮尾「成果」卡的清单：渲染层从这一轮的消息算出时间窗和点名写过的文件（chat/turnOutputs.ts），
 * 主进程按它列共享文件夹（team-store listTeamOutputs）。卡片本身只是把这两步接起来。
 *
 * 场景（2026-11-13 实撞的两种错）：话题 A 第一轮做了个小游戏；之后同团队的话题 B 写了一份报告；
 * 再之后话题 A 第二轮改了游戏的 index.html。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../src/renderer/src/types'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-team-turn-outputs-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME } }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false }))
vi.mock('../../src/main/conversation-service', () => ({ peekConversation: () => null, listConversationsCached: () => [], updateConversationConfig: async () => true }))

const store = await import('../../src/main/team-store')
const { outputFilesFromMessages, turnFileWindow } = await import('../../src/renderer/src/chat/turnOutputs')
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

const T = Date.now() - 86_400_000
const at = (file: string, ms: number, body = 'x'): void => { writeFileSync(file, body); utimesSync(file, ms / 1000, ms / 1000) }
const msg = (fields: Partial<ChatMessage> & { timestamp: number }): ChatMessage => ({ id: `m-${Math.random()}`, role: 'tool', content: '', ...fields }) as ChatMessage

const team = store.foundTeam({ name: '做游戏也写报告的组' })
const shared = store.readTeam(team.id)!.sharedDir
const game = join(shared, 'game')
mkdirSync(game)

// 话题 A 第一轮：T 发话；组长 write 了 index.html，交接给成员、成员 write 了 art.svg，又用命令行生成了 bgm.mp3；T+5s 回复收尾
const turnOne: ChatMessage[] = [
  msg({ toolName: 'write', toolArgs: JSON.stringify({ path: join(game, 'index.html') }), timestamp: T + 1000 }),
  msg({
    toolName: 'subagent',
    timestamp: T + 1500,
    toolArgs: JSON.stringify({ messages: [
      { role: 'assistant', timestamp: T + 2000, content: [
        { type: 'toolCall', id: 'w1', name: 'write', arguments: { path: join(game, 'art.svg') } },
        { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'make-bgm > bgm.mp3' } }
      ] },
      { role: 'toolResult', toolCallId: 'w1', isError: false, timestamp: T + 2500 },
      { role: 'toolResult', toolCallId: 'b1', isError: false, timestamp: T + 3000 }
    ] })
  }),
  msg({ role: 'assistant', content: '小游戏做好了', timestamp: T + 5000 })
]
at(join(game, 'index.html'), T + 1000, '<title>麦田</title>')
at(join(game, 'art.svg'), T + 2200)
at(join(game, 'bgm.mp3'), T + 3000)
// 话题 B 一分钟后写的报告；话题 A 第二轮两分钟后改了 index.html 和 art.svg
at(join(shared, '竞品报告.pdf'), T + 60_000)
at(join(game, 'index.html'), T + 120_000, '<title>麦田 2</title>')
at(join(game, 'art.svg'), T + 120_000)

const listTurnOne = () => {
  const { since, until } = turnFileWindow(T, turnOne)
  return store.listTeamOutputs(team.id, since, until, outputFilesFromMessages(turnOne).map(file => file.path!))
}

describe('团队话题：一轮的成果清单', () => {
  it('I1 跑完的最后一轮不列这一轮收尾之后才改的文件（别的话题后来写的报告不混进来）', () => {
    const { until } = turnFileWindow(T, turnOne)
    expect(until).toBe(T + 7000)
    expect(listTurnOne().map(file => file.rel)).not.toContain('竞品报告.pdf')
  })

  it('I2 这一轮的工具调用（组长的、交接里成员的）写过的文件，后面的轮次再改也还在这一轮的卡上——文件删了就不列', () => {
    const rels = listTurnOne().map(file => file.rel)
    expect(rels).toContain('game/index.html')
    expect(rels).toContain('game/art.svg')
    expect(listTurnOne().find(file => file.rel === 'game/index.html')).toMatchObject({ title: '麦田 2', path: join(game, 'index.html') })
    rmSync(join(game, 'art.svg'))
    expect(listTurnOne().map(file => file.rel)).not.toContain('game/art.svg')
  })

  it('I3 命令行建的文件没有工具路径，靠这一轮的时间窗照样列出来', () => {
    expect(listTurnOne().map(file => file.rel)).toContain('game/bgm.mp3')
  })
})
