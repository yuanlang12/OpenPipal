/**
 * 云电脑归谁、开关机与回收。
 *
 * 归属（2026-09-28 所有者拍板）：团队话题共用团队那一台（对应团队 shared/ 文件夹），
 * 团队外的对话一个对话一台。删对话 / 删团队时把对应那台删掉——E2B 从不自动清理休眠的机器。
 *
 * 休眠交给服务商在云端做：开机时就定好「超时 = 休眠」，每次有活把倒计时拨回「闲置时长」。
 * 这样 App 退出、崩溃、断网，机器照样按时休眠，不会一直计费。命令比闲置时长还长时，
 * 倒计时先拨到命令时限，免得跑到一半被休眠。
 *
 * 哪台机器归谁记在 ~/.openpipal/cloud-computers.json；没用过云电脑的用户这个文件都不存在，
 * 删对话时只读一下它就返回，SDK 一行都不加载。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Sandbox } from '@e2b/desktop'
import { dataPath } from './data-root'
import { getCloudComputerConfig, normalizeCloudSite } from './config-manager'
import { CloudExecutionEnv, e2bMachine, type CloudMachine } from './cloud-computer-env'
import type { OpenPipalExecutionPolicy } from './openpipal-execution-env'

export type CloudComputerOwner = { kind: 'conversation'; id: string } | { kind: 'team'; id: string }

/** created = 新开的一台；resumed = 原来那台（从休眠里叫醒或本来就开着）；replaced = 原来那台没了，换了一台新的 */
export type CloudComputerOpenStatus = 'created' | 'resumed' | 'replaced'

interface MachineRecord {
  provider: 'e2b'
  machineId: string
  createdAt: number
  lastUsedAt: number
  /** 删对话 / 删团队时没删成（没 key、断网），下次有机会再删 */
  pendingDelete?: boolean
  /** 用户在这台机器上点过允许的网站（名单外的，AI 申请、用户批的）；换机器时跟着带过去 */
  allowedSites?: string[]
}

interface Registry {
  machines: Record<string, MachineRecord>
}

export interface OpenedCloudComputer {
  machineId: string
  status: CloudComputerOpenStatus
  machine: CloudMachine
}

interface LiveEntry {
  sandbox: Sandbox
  machineId: string
  status: CloudComputerOpenStatus
  lastTouchAt: number
  /** 正在叫醒：同一时刻多个请求撞上休眠，只叫一次 */
  waking?: Promise<boolean>
  /** 这台机器上现在生效的出口规矩（序列化后比对），名单变了才去重设 */
  network: string
}

/** 拨倒计时最多每 30 秒一次：每条命令都去拨一次是白白多一趟往返 */
const TOUCH_THROTTLE_MS = 30_000

const live = new Map<string, Promise<LiveEntry>>()

/** SDK 只在真用到云电脑时才加载，且全进程只加载一次 */
let sdk: Promise<typeof import('@e2b/desktop')> | undefined
export function loadSdk(): Promise<typeof import('@e2b/desktop')> {
  sdk ??= import('@e2b/desktop')
  return sdk
}

function registryPath(): string {
  return dataPath('cloud-computers.json')
}

function readRegistry(): Registry {
  try {
    const parsed = JSON.parse(readFileSync(registryPath(), 'utf-8'))
    return parsed && typeof parsed.machines === 'object' ? parsed : { machines: {} }
  } catch {
    return { machines: {} }
  }
}

function writeRegistry(registry: Registry): void {
  const file = registryPath()
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(registry, null, 2), { mode: 0o600 })
  renameSync(temp, file)
}

function updateRecord(key: string, change: (record: MachineRecord | undefined) => MachineRecord | undefined): void {
  const registry = readRegistry()
  const next = change(registry.machines[key])
  if (next) registry.machines[key] = next
  else delete registry.machines[key]
  writeRegistry(registry)
}

function ownerKey(owner: CloudComputerOwner): string {
  return `${owner.kind}:${owner.id}`
}

/** 这条对话该用哪台：团队话题用团队那台，别的对话一台一个。 */
export function cloudComputerOwner(conversationId: string, teamId?: string): CloudComputerOwner {
  return teamId ? { kind: 'team', id: teamId } : { kind: 'conversation', id: conversationId }
}

/** 服务商那边已经没有这台机器了（删过、或被回收） */
export function isGone(error: unknown): boolean {
  const name = error instanceof Error ? error.name : ''
  return name === 'NotFoundError' || name === 'SandboxNotFoundError'
}

export const ALL_TRAFFIC = '0.0.0.0/0'

/**
 * 这台云电脑现在能上的网站：设置里的名单 + 用户在这台机器上点过允许的。null = 设置里选了不限制。
 * 服务商只能在 80/443 端口按域名放行，别的端口只认 IP，所以名单外的一律不通。
 */
export function cloudComputerSites(owner: CloudComputerOwner): string[] | null {
  const { network, allowedSites } = getCloudComputerConfig()
  if (network === 'open') return null
  const granted = existsSync(registryPath()) ? readRegistry().machines[ownerKey(owner)]?.allowedSites ?? [] : []
  return Array.from(new Set([...allowedSites, ...granted]))
}

/** 交给服务商的出口规矩。不限制时是空的——更新接口整张替换，空的就是把限制全撤掉 */
function networkRules(owner: CloudComputerOwner): { allowOut?: string[]; denyOut?: string[] } {
  const sites = cloudComputerSites(owner)
  return sites ? { allowOut: sites, denyOut: [ALL_TRAFFIC] } : {}
}

export function requireApiKey(): { apiKey: string; idleMs: number } {
  const { apiKey, idleMinutes } = getCloudComputerConfig()
  if (!apiKey) throw new Error('还没有配置云电脑：到 设置 → 云电脑 填入 E2B 的 API Key。')
  return { apiKey, idleMs: idleMinutes * 60_000 }
}

async function openLive(key: string, owner: CloudComputerOwner): Promise<LiveEntry> {
  const { apiKey, idleMs } = requireApiKey()
  const { Sandbox } = await loadSdk()
  const record = readRegistry().machines[key]
  const rules = networkRules(owner)
  if (record && !record.pendingDelete) {
    try {
      // connect 会把休眠的机器叫醒；超时 = 休眠这条设定跟着机器走，叫醒后照样生效
      const sandbox = await Sandbox.connect(record.machineId, { apiKey, timeoutMs: idleMs })
      // 出口规矩也跟着机器走（2026-09-29 真机验过休眠叫醒后还在），但名单可能在 App 没开时改过：按现在的重设一次
      await sandbox.updateNetwork(rules)
      updateRecord(key, current => current && { ...current, lastUsedAt: Date.now() })
      return { sandbox, machineId: record.machineId, status: 'resumed', lastTouchAt: Date.now(), network: JSON.stringify(rules) }
    } catch (error) {
      if (!isGone(error)) throw error
      console.warn(`[cloud-computer] ${key} 原来那台已不在，换一台新的`)
    }
  }
  const sandbox = await Sandbox.create({
    apiKey,
    timeoutMs: idleMs,
    lifecycle: { onTimeout: 'pause', autoResume: false },
    ...(rules.allowOut ? { network: rules } : {})
  })
  const now = Date.now()
  // 用户在原来那台上批过的网站，换了机器照样算数
  updateRecord(key, () => ({
    provider: 'e2b',
    machineId: sandbox.sandboxId,
    createdAt: now,
    lastUsedAt: now,
    ...(record?.allowedSites?.length ? { allowedSites: record.allowedSites } : {})
  }))
  return { sandbox, machineId: sandbox.sandboxId, status: record ? 'replaced' : 'created', lastTouchAt: now, network: JSON.stringify(rules) }
}

/**
 * 名单变了（设置里改了、用户刚批了一个网站）就把这台机器的出口规矩重设一遍。
 * 机器可能正在休眠，先 connect（开着的机器只是拿个新连接，休眠的会被叫醒——反正马上要用它）。
 */
async function syncNetwork(owner: CloudComputerOwner, entry: LiveEntry): Promise<void> {
  const rules = networkRules(owner)
  const signature = JSON.stringify(rules)
  if (entry.network === signature) return
  const { apiKey, idleMs } = requireApiKey()
  const { Sandbox } = await loadSdk()
  entry.sandbox = await Sandbox.connect(entry.machineId, { apiKey, timeoutMs: idleMs })
  await entry.sandbox.updateNetwork(rules)
  entry.network = signature
  console.log(`[cloud-computer] ${ownerKey(owner)} 的上网名单已更新`)
}

/**
 * 用户在卡片上点了允许：这个网站记到这台机器名下，马上生效。返回这台机器现在能上的全部网站。
 * 批过的只跟着这台机器（团队话题就是团队那台），不进设置里的名单。
 */
export async function allowCloudComputerSite(owner: CloudComputerOwner, site: string): Promise<string[]> {
  const normalized = normalizeCloudSite(site)
  if (!normalized) throw new Error(`不是有效的网站：${site}（只写域名，比如 example.com 或 *.example.com）`)
  const key = ownerKey(owner)
  updateRecord(key, current => current && {
    ...current,
    allowedSites: Array.from(new Set([...(current.allowedSites ?? []), normalized]))
  })
  const pending = live.get(key)
  if (pending) await syncNetwork(owner, await pending)
  return cloudComputerSites(owner) ?? []
}

/** 有活干就把休眠倒计时拨回去；holdMs 是这次活最长要多久（长命令），取两者大的。 */
function touch(key: string, entry: LiveEntry, holdMs: number): void {
  const { idleMs } = requireApiKey()
  const now = Date.now()
  if (holdMs <= idleMs && now - entry.lastTouchAt < TOUCH_THROTTLE_MS) return
  entry.lastTouchAt = now
  void entry.sandbox.setTimeout(Math.max(idleMs, holdMs)).catch((error: unknown) => {
    console.warn('[cloud-computer] 延长休眠倒计时失败:', error instanceof Error ? error.message : String(error))
  })
  try {
    updateRecord(key, current => current && { ...current, lastUsedAt: now })
  } catch {
    // 记录最近使用时间只是给清理用的，写不进去不影响干活
  }
}

/**
 * 闲置到点后机器在云端已经休眠，手里的连接却还是旧的：这时请求会报 TimeoutError（读写）
 * 或 SandboxNotFoundError（命令）——2026-09-28 实测。查一下状态确认是休眠，就叫醒它。
 * 只在确认休眠时才重试：休眠状态下请求根本没落到机器上，重试不会把一次写入做成两次。
 */
function mayBeAsleep(error: unknown): boolean {
  const name = error instanceof Error ? error.name : ''
  return name === 'TimeoutError' || name === 'SandboxNotFoundError' || name === 'NotFoundError'
}

async function wakeIfAsleep(entry: LiveEntry): Promise<boolean> {
  entry.waking ??= (async () => {
    const { apiKey, idleMs } = requireApiKey()
    const { Sandbox } = await loadSdk()
    const info = await Sandbox.getInfo(entry.machineId, { apiKey })
    if (info.state !== 'paused') return false
    entry.sandbox = await Sandbox.connect(entry.machineId, { apiKey, timeoutMs: idleMs })
    entry.lastTouchAt = Date.now()
    console.log('[cloud-computer] 云电脑已从休眠中叫醒')
    return true
  })().finally(() => { entry.waking = undefined })
  return entry.waking
}

/** 每次读写、每条命令前后都拨一下倒计时；遇到机器已休眠就叫醒再做一次。 */
function liveMachine(entry: LiveEntry, onActivity: (holdMs: number) => void): CloudMachine {
  const call = async <R>(run: (machine: CloudMachine) => Promise<R>, holdMs = 0): Promise<R> => {
    onActivity(holdMs)
    try {
      return await run(e2bMachine(entry.sandbox))
    } catch (error) {
      if (mayBeAsleep(error) && await wakeIfAsleep(entry).catch(() => false)) return run(e2bMachine(entry.sandbox))
      throw error
    }
  }
  return {
    home: e2bMachine(entry.sandbox).home,
    readText: (filePath, signal) => call(machine => machine.readText(filePath, signal)),
    readBytes: (filePath, signal) => call(machine => machine.readBytes(filePath, signal)),
    write: (filePath, data, signal) => call(machine => machine.write(filePath, data, signal)),
    list: (dirPath, signal) => call(machine => machine.list(dirPath, signal)),
    info: (filePath, signal) => call(machine => machine.info(filePath, signal)),
    exists: (filePath, signal) => call(machine => machine.exists(filePath, signal)),
    makeDir: (dirPath, signal) => call(machine => machine.makeDir(dirPath, signal)),
    rename: (from, to, signal) => call(machine => machine.rename(from, to, signal)),
    async start(command, options) {
      const running = await call(machine => machine.start(command, options), options.timeoutMs)
      return {
        wait: () => running.wait().finally(() => onActivity(0)),
        kill: () => running.kill()
      }
    }
  }
}

/** 打开（或叫醒）这个归属的云电脑。同一归属同时来两次，共用一次开机。 */
export async function openCloudComputer(owner: CloudComputerOwner): Promise<OpenedCloudComputer> {
  const key = ownerKey(owner)
  void sweepPendingDeletes()
  let pending = live.get(key)
  // 开机 / 换机只对触发它的那一次（和同时挤进来的）算数；之后每轮再开都是「还是那台」
  const opensNow = !pending
  if (!pending) {
    pending = openLive(key, owner)
    live.set(key, pending)
    booting.add(key)
    pending.then(
      () => booting.delete(key),
      () => {
        booting.delete(key)
        live.delete(key)
      }
    )
  }
  const entry = await pending
  await syncNetwork(owner, entry)
  return {
    machineId: entry.machineId,
    status: opensNow ? entry.status : 'resumed',
    machine: liveMachine(entry, holdMs => touch(key, entry, holdMs))
  }
}

/** 正在开机（或叫醒）的归属：界面上显示「开机中」 */
const booting = new Set<string>()

/** 界面上显示的状态：none = 还没有机器；booting = 开机中；running = 运行中；paused = 已休眠 */
export type CloudComputerState = 'none' | 'booting' | 'running' | 'paused'

/** 现查服务商，不存：休眠是云端到点自己做的，本地记的状态随时会过时。 */
export async function cloudComputerState(owner: CloudComputerOwner): Promise<CloudComputerState> {
  const key = ownerKey(owner)
  if (booting.has(key)) return 'booting'
  if (!existsSync(registryPath())) return 'none'
  const record = readRegistry().machines[key]
  if (!record || record.pendingDelete) return 'none'
  const { apiKey } = requireApiKey()
  const { Sandbox } = await loadSdk()
  try {
    const info = await Sandbox.getInfo(record.machineId, { apiKey })
    return info.state === 'paused' ? 'paused' : 'running'
  } catch (error) {
    if (isGone(error)) return 'none'
    throw error
  }
}

/**
 * 关掉开关时让它马上休眠（不等闲置计时）。只用于对话自己的那台：团队那台别的话题可能正在用，
 * 交给闲置计时。手里的连接留着——下次再用时撞上休眠会自动叫醒。
 */
export async function sleepCloudComputer(owner: CloudComputerOwner): Promise<void> {
  if (!existsSync(registryPath())) return
  const key = ownerKey(owner)
  const record = readRegistry().machines[key]
  if (!record || record.pendingDelete) return
  const { apiKey } = requireApiKey()
  const { Sandbox } = await loadSdk()
  try {
    await Sandbox.pause(record.machineId, { apiKey })
    console.log(`[cloud-computer] ${key} 的云电脑已休眠`)
  } catch (error) {
    if (!isGone(error)) throw error
  }
}

/** 给这条对话一个跑在云电脑上的执行环境（2d 接进对话时用）。 */
export async function openCloudExecutionEnv(
  owner: CloudComputerOwner,
  policy: OpenPipalExecutionPolicy
): Promise<{ env: CloudExecutionEnv; status: CloudComputerOpenStatus }> {
  const opened = await openCloudComputer(owner)
  return { env: new CloudExecutionEnv(opened.machine, policy), status: opened.status }
}

async function deleteMachine(key: string, record: MachineRecord): Promise<void> {
  try {
    const { apiKey } = requireApiKey()
    const { Sandbox } = await loadSdk()
    await Sandbox.kill(record.machineId, { apiKey })
    updateRecord(key, () => undefined)
    console.log(`[cloud-computer] 已删除 ${key} 的云电脑`)
  } catch (error) {
    if (isGone(error)) {
      updateRecord(key, () => undefined)
      return
    }
    updateRecord(key, current => current && { ...current, pendingDelete: true })
    console.warn(`[cloud-computer] 删除 ${key} 的云电脑没成功，下次再试:`, error instanceof Error ? error.message : String(error))
  }
}

/** 删对话 / 删团队时调用：这个归属名下有云电脑就删掉，没有就什么都不做。 */
export async function releaseCloudComputer(owner: CloudComputerOwner): Promise<void> {
  if (!existsSync(registryPath())) return
  const key = ownerKey(owner)
  const record = readRegistry().machines[key]
  live.delete(key)
  if (record) await deleteMachine(key, record)
}

let sweeping = false
/** 之前没删成的，趁这次有网有 key 再删一次。 */
async function sweepPendingDeletes(): Promise<void> {
  if (sweeping || !existsSync(registryPath())) return
  sweeping = true
  try {
    const pending = Object.entries(readRegistry().machines).filter(([, record]) => record.pendingDelete)
    for (const [key, record] of pending) await deleteMachine(key, record)
  } finally {
    sweeping = false
  }
}

/** 单测用：丢掉内存里的连接，模拟 App 重启。 */
export function forgetLiveCloudComputers(): void {
  live.clear()
}
