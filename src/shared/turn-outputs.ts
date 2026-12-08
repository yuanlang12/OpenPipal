/**
 * 一轮做完后，哪些文件算「成果」（主人要打开来用 / 给人看的），哪些只是过程里留下的。
 * 对话里的成果卡只把成果摆出来，其余收在「其他文件」里——一个网页项目有十几个文件，主人要点的只有入口那一个
 * （所有者 2026-11-13："产物可能不是这次会话里的所有文件，优先把其中产物的部分提出来展示"）。
 *
 * 规则是确定的，不问模型：
 *   1. 含 index.html 的文件夹 = 一个网页成果，入口是 index.html；文件夹里别的文件都是它的零件
 *   2. 其余文件按类型：演示 / 文档 / 表格 / PDF / 压缩包 / 音视频 / 图片 / 单个网页 = 成果
 *   3. 完成标准、做法说明、验收记录、README、清单、锁文件、源码 = 过程文件
 *   4. 一份成果都没挑出来时，说明文字（.md / .txt）就是这一轮的成果（只交了一份报告的情况）
 *   5. 回复正文里用链接指到的文件一定算成果——那是 AI 自己说的"东西在这儿"
 * 「出过成品才卡验收」（team-acceptance.ts）用的是同一份类型表和过程文件名单（isDeliverableFile = 规则 2、3），
 * 以及下面同一份"出成品的工具"名单。规则 4、5 只管卡上怎么摆：单凭文件名分不清一份 .md 是报告还是分工笔记，
 * 拿它卡验收会让纯分派的轮次也被拦。
 */

/** 直接在对话里出成品的工具（预览 / 文档 / 导出）：调成功一次，这一轮就算出过成品 */
export const CHAT_DELIVERABLE_TOOLS: readonly string[] = ['create_artifact', 'edit_artifact', 'generate_document', 'export_artifact']
/**
 * 会在磁盘上落文件的工具（子代理也算：它可能在里面写）。一轮里一个都没调过，
 * 共享文件夹里这段时间冒出来的东西就不是这一轮做的（同团队别的话题在跑）。
 */
export const FILE_PRODUCING_TOOLS: readonly string[] = [
  ...CHAT_DELIVERABLE_TOOLS, 'write', 'edit', 'bash', 'powershell', 'execute_code', 'copy_starter_component', 'subagent'
]

export interface OutputFile {
  /** 相对路径（团队共享文件夹内），或普通对话里的绝对路径 */
  rel: string
  size?: number
  mtime?: number
  /** 绝对路径；给了才能打开 / 在访达中显示 */
  path?: string
  /** 网页的 <title>；没有就用文件名 */
  title?: string
}

/** 'app' 不按扩展名认：是 Pal 做的应用包（一个带 plugin.json + mcp.json 的文件夹），由主进程看过才知道 */
export type DeliverableKind = 'web' | 'slides' | 'doc' | 'sheet' | 'pdf' | 'archive' | 'video' | 'audio' | 'image' | 'text' | 'app'

/** Pal 做的应用包（主进程 built-apps.ts inspectAppPackage 看出来的） */
export interface BuiltAppPackage {
  dir: string
  name: string
  label: string
  state: 'new' | 'changed' | 'installed'
  problem?: string
  unsandboxed?: boolean
}

/** 把属于某个应用包的文件拿掉：它们是应用的零件，卡上只摆应用那一行 */
export function withoutAppParts<T extends { path?: string }>(files: T[], apps: Array<{ dir: string }>): T[] {
  if (apps.length === 0) return files
  return files.filter(file => !apps.some(app => file.path === app.dir || file.path?.startsWith(`${app.dir}/`) || file.path?.startsWith(`${app.dir}\\`)))
}

export interface Deliverable {
  kind: DeliverableKind
  /** 要打开的那个文件 */
  file: OutputFile
  /** 摆给主人看的名字 */
  name: string
  /** 网页成果的零件数（不含入口） */
  parts: number
}

export interface PickedOutputs {
  deliverables: Deliverable[]
  others: OutputFile[]
}

const KIND_BY_EXT: Record<string, DeliverableKind> = {
  html: 'web', htm: 'web',
  pptx: 'slides', ppt: 'slides', key: 'slides',
  docx: 'doc', doc: 'doc', pages: 'doc',
  xlsx: 'sheet', xls: 'sheet', numbers: 'sheet',
  pdf: 'pdf',
  zip: 'archive',
  mp4: 'video', mov: 'video', webm: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio',
  png: 'image', jpg: 'image', jpeg: 'image', svg: 'image', gif: 'image', webp: 'image'
}
const TEXT_EXT = /\.(md|markdown|txt)$/i
/** 过程文件：团队自己的标准 / 做法 / 验收记录，以及各种说明与清单 */
const PROCESS_DOC = /^(acceptance|design|qa|readme|notes?|todo|changelog|license|plan|handoff)\b/i

const extOf = (rel: string): string => (rel.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase()
const baseOf = (rel: string): string => rel.split(/[\\/]/).pop() || rel
const dirOf = (rel: string): string => rel.split(/[\\/]/).slice(0, -1).join('/')

/** 按扩展名认类型（资料库给主人放进来的文件挑图标用）；表里没有的返回 undefined */
export const deliverableKindOf = (rel: string): DeliverableKind | undefined => KIND_BY_EXT[extOf(rel)]

/** 这个文件算不算成品：类型在表里、又不是过程文件（team-acceptance 的"这一轮出过成品吗"也问它） */
export function isDeliverableFile(rel: string): boolean {
  return extOf(rel) in KIND_BY_EXT && !PROCESS_DOC.test(baseOf(rel))
}

/** 回复正文里用 Markdown 链接指到的本地文件（computer:// / file:// / 绝对路径），取解码后的路径 */
function linkedPaths(replyText: string): string[] {
  const out: string[] = []
  for (const match of Array.from(replyText.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g))) {
    const href = match[1]
    if (/^https?:/i.test(href)) continue
    let path = href.replace(/^(computer|file):\/\//i, '')
    try { path = decodeURIComponent(path) } catch { /* 坏的转义照原样比 */ }
    out.push(path)
  }
  return out
}

export function pickTurnOutputs(files: OutputFile[], replyText = ''): PickedOutputs {
  const linked = linkedPaths(replyText)
  const isLinked = (file: OutputFile): boolean =>
    linked.some(path => path === file.path || path === file.rel || path.endsWith(`/${file.rel}`))

  // 1. 网页项目：含 index.html 的文件夹，浅的先认；已经归了某个项目的子文件夹不再另起
  const webRoots = files
    .filter(file => /^index\.html?$/i.test(baseOf(file.rel)))
    .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length)
    .reduce<OutputFile[]>((roots, entry) => {
      const dir = dirOf(entry.rel)
      const inside = roots.some(root => { const rootDir = dirOf(root.rel); return rootDir === '' || dir === rootDir || dir.startsWith(`${rootDir}/`) })
      return inside ? roots : [...roots, entry]
    }, [])
  const rootOf = (file: OutputFile): OutputFile | undefined => webRoots.find(root => {
    const rootDir = dirOf(root.rel)
    return rootDir === '' ? dirOf(file.rel) !== '' || file === root : file.rel.startsWith(`${rootDir}/`)
  })

  const deliverables: Deliverable[] = []
  const others: OutputFile[] = []
  const texts: OutputFile[] = []
  for (const root of webRoots) {
    const parts = files.filter(file => file !== root && rootOf(file) === root).length
    deliverables.push({ kind: 'web', file: root, name: root.title?.trim() || baseOf(dirOf(root.rel)) || baseOf(root.rel), parts })
  }
  for (const file of files) {
    if (webRoots.includes(file)) continue
    const kind = KIND_BY_EXT[extOf(file.rel)]
    const base = baseOf(file.rel)
    // 项目里的零件（素材图、脚本）不单拿出来；但回复里专门给了链接的照样算成果
    if (rootOf(file) && !isLinked(file)) { others.push(file); continue }
    if (kind && isDeliverableFile(file.rel)) { deliverables.push({ kind, file, name: file.title?.trim() || base, parts: 0 }); continue }
    if (isLinked(file) && !PROCESS_DOC.test(base)) { deliverables.push({ kind: kind ?? 'text', file, name: base, parts: 0 }); continue }
    if (TEXT_EXT.test(base) && !PROCESS_DOC.test(base)) { texts.push(file); continue }
    others.push(file)
  }
  // 4. 只交了说明文字的一轮：文字就是成果
  if (deliverables.length === 0) for (const file of texts) deliverables.push({ kind: 'text', file, name: baseOf(file.rel), parts: 0 })
  else others.push(...texts)

  // 回复里点了名的排最前，其次网页，再按改动时间新的在前
  const rank = (item: Deliverable): number => (isLinked(item.file) ? 0 : item.kind === 'web' ? 1 : 2)
  deliverables.sort((a, b) => rank(a) - rank(b) || (b.file.mtime ?? 0) - (a.file.mtime ?? 0) || a.file.rel.localeCompare(b.file.rel))
  others.sort((a, b) => a.rel.localeCompare(b.rel))
  return { deliverables, others }
}
