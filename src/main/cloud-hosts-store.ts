/**
 * 哪个团队搬到了云端电脑上：记录（cloud-hosts.json，含远程口令明文，进了凭据拒读写名单）和"正在搬"。
 *
 * 单独一个不碰 electron 的小模块（SDK 只在删机器时才按需加载）：team-store 的 teamHaltReason 要问"这个团队在不在云端电脑上"
 * （在就停着，不管 team.md 里的 status 被谁改成了什么），左栏的团队列表也要带上这一项。
 * 搬的过程本身在 cloud-team-host.ts。不和 cloud-computers.json 合一份：那份不在凭据名单里，这份有口令。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { getCloudHostsPath } from './credential-paths'

export interface CloudHostRecord {
  machineId: string
  /** 公开地址（不带协议），如 3032-<机器 id>.e2b.app */
  host: string
  passcode: string
  /** 装好、起来、公开地址答应过一次。没答应过的记录 = 上次没搬完，界面给"删掉那台" */
  ready: boolean
}

export function readCloudHosts(): Record<string, CloudHostRecord> {
  try {
    const parsed = JSON.parse(readFileSync(getCloudHostsPath(), 'utf8'))
    return parsed && typeof parsed.teams === 'object' && parsed.teams ? parsed.teams : {}
  } catch {
    return {}
  }
}

export function updateCloudHost(teamId: string, change: (record: CloudHostRecord | undefined) => CloudHostRecord | undefined): void {
  const teams = readCloudHosts()
  const next = change(teams[teamId])
  if (next) teams[teamId] = next
  else delete teams[teamId]
  const file = getCloudHostsPath()
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify({ teams }, null, 2), { mode: 0o600 })
  renameSync(temp, file)
}

/** 正在搬（上去或回来）的团队：只在这个进程里记，搬的那一步一结束就清 */
const moving = new Set<string>()
export function setTeamMoving(teamId: string, on: boolean): void {
  if (on) moving.add(teamId)
  else moving.delete(teamId)
}

/** 这个团队在云端电脑上（或正在搬）吗：给 teamHaltReason 和团队列表用（不带口令）。列一串团队时把读好的记录传进来，省得每个团队读一遍 */
export function teamCloudState(teamId: string, hosts: Record<string, CloudHostRecord> = readCloudHosts()): { url: string; ready: boolean } | 'moving' | null {
  if (moving.has(teamId)) return 'moving'
  const record = hosts[teamId]
  return record ? { url: `https://${record.host}`, ready: record.ready } : null
}

/** 删掉这个团队在云端的那台机器和本机的记录（删团队、上次没搬完、搬回来之后都走这里）。机器已经不在了也算删掉。没有记录返回 false */
export async function stopTeamCloudHost(teamId: string): Promise<boolean> {
  const record = readCloudHosts()[teamId]
  if (!record) return false
  const { isGone, loadSdk, requireApiKey } = await import('./cloud-computer-manager')
  const { Sandbox } = await loadSdk()
  try {
    await Sandbox.kill(record.machineId, { apiKey: requireApiKey().apiKey })
  } catch (error) {
    if (!isGone(error)) throw error
  }
  updateCloudHost(teamId, () => undefined)
  return true
}
