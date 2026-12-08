/**
 * grep / find / ls 在云电脑上的那一半：工具定义、上限、结果排版都和本机同一份
 * （openpipal-search-tools.ts），这里只换「在哪儿找」。
 *
 * 本机那份在隔离 worker 里直接读硬盘；云电脑上用机器自带的 git 与 GNU findutils 在云端找，
 * 只把结果拿回来（E2B 桌面镜像自带这两样，2026-09-28 实测）：
 * - grep 用 git grep：git 项目里走 --untracked（认 .gitignore），不是 git 项目走 --no-index --exclude-standard。
 * - find / ls 先在云端列进临时文件（一次可能几 MB，超过命令输出的截获上限），再拿回来按本机同一套 glob 规则筛。
 * 脚本只用 POSIX find / printf / head 和 git，macOS 上也能跑——单测就拿它和本机 worker 逐字对照。
 * 和本机的差别：只认 .gitignore（不认 .ignore / .rgignore / .fdignore）；grep 不跳过大文件；正则是 PCRE。
 */
import path from 'node:path'
import type { ExecutionEnv } from './execution-env'
import type {
  OpenPipalSearchBackend,
  SearchWorkerRequest,
  WorkerFindResult,
  WorkerGrepMatch,
  WorkerGrepResult,
  WorkerLsResult
} from './agent-runtime/openpipal-search-tools'

const posix = path.posix

/** 一次拿回的 grep 输出：留在执行环境单路输出 128KB 的截获上限以内 */
const GREP_OUTPUT_BYTES = 120_000
/** 每行最多拿回这么多字节；本机的行长上限是 500 字，拿回来再截 */
const GREP_LINE_BYTES = 4_096
/** 列目录的临时文件最多这么大：5 万条路径绰绰有余，防一个巨型目录把内存吃满 */
const LISTING_MAX_BYTES = 16 * 1024 * 1024
/** 本机 worker 默认 8 秒；云端多了网络往返，还可能要先把休眠的机器叫醒 */
const CLOUD_MIN_TIMEOUT_MS = 20_000

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 与本机 worker 同一条：.env 开头的名字一律不列、不搜 */
function isHardDeniedCredentialName(name: string): boolean {
  return /^\.env/i.test(name)
}

/** 与本机 worker 同一个排序：先不分大小写比，再按原样比 */
function compareStable(left: string, right: string): number {
  const foldedLeft = left.toLowerCase()
  const foldedRight = right.toLowerCase()
  if (foldedLeft < foldedRight) return -1
  if (foldedLeft > foldedRight) return 1
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** 与本机 worker 同一套 glob 规则：带 / 的对相对路径，不带的只对文件名 */
function createGlobMatcher(pattern: string): (relativePath: string, name: string) => boolean {
  const normalized = pattern.replace(/\\/g, '/')
  const matchRelativePath = normalized.includes('/')
  try {
    posix.matchesGlob('', normalized)
  } catch (error) {
    throw new Error('Invalid glob pattern: ' + (error instanceof Error ? error.message : String(error)))
  }
  return (relativePath, name) => posix.matchesGlob(matchRelativePath ? relativePath : name, normalized)
}

/** git 的 pathspec 不认 {a,b}，模型又常写 *.{ts,tsx}：先展开成几条 */
export function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]*)\}/.exec(pattern)
  if (!match) return [pattern]
  const head = pattern.slice(0, match.index)
  const tail = pattern.slice(match.index + match[0].length)
  return match[1].split(',').flatMap(option => expandBraces(head + option + tail))
}

/** 本机 glob 规则翻成 git pathspec：不带 / 的匹配任意层的文件名 */
export function globPathspecs(glob: string): string[] {
  const normalized = glob.replace(/\\/g, '/')
  return expandBraces(normalized).map(pattern =>
    pattern.includes('/') ? `:(glob)${pattern.replace(/^\.\//, '')}` : `:(glob)**/${pattern}`
  )
}

async function run(
  env: ExecutionEnv,
  script: string,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const effectiveMs = Math.max(timeoutMs, CLOUD_MIN_TIMEOUT_MS)
  const result = await env.exec(script, { timeout: Math.ceil(effectiveMs / 1000), abortSignal: signal })
  if (!result.ok) {
    if (result.error.code === 'aborted') throw new Error('Operation aborted')
    if (result.error.code === 'timeout') throw new Error(`Search timed out after ${effectiveMs}ms`)
    throw new Error(result.error.message)
  }
  return result.value
}

function failure(stderr: string, fallback: string): Error {
  const detail = stderr.trim().split('\n').filter(Boolean).pop()
  return new Error(detail ? detail.replace(/^fatal:\s*/, '') : fallback)
}

async function rootKind(env: ExecutionEnv, rootPath: string, signal: AbortSignal | undefined): Promise<'file' | 'directory'> {
  const info = await env.fileInfo(rootPath, signal)
  if (!info.ok) throw new Error(`Cannot read ${rootPath}: ${info.error.message}`)
  if (info.value.kind === 'file' || info.value.kind === 'directory') return info.value.kind
  throw new Error('Not a regular file or directory: ' + rootPath)
}

function clipLine(text: string, maxLineLength: number): { text: string; truncated: boolean } {
  if (text.length <= maxLineLength) return { text, truncated: false }
  return { text: text.slice(0, maxLineLength) + '... [truncated]', truncated: true }
}

function grepMatchCost(match: WorkerGrepMatch): number {
  let total = match.displayPath.length + 32
  for (const line of match.lines) total += match.displayPath.length + line.text.length + 32
  return total
}

/**
 * 读 git grep --heading --break 的输出：空行后面一行是文件名，`--` 隔开同一文件的两段，
 * 其余每行是「行号:内容」（命中）或「行号-内容」（上下文）。
 */
export function parseGitGrepOutput(
  stdout: string,
  request: Pick<SearchWorkerRequest, 'limit' | 'maxLineLength' | 'maxResultChars'>,
  outputCut: boolean
): Omit<WorkerGrepResult, 'operation' | 'scanLimitReached' | 'largeFilesSkipped'> {
  const lines = stdout.split('\n')
  // 输出被截断时最后一行多半是半行，丢掉
  if (outputCut) lines.pop()
  const groups: WorkerGrepMatch[] = []
  let currentPath: string | undefined
  let current: WorkerGrepMatch | undefined
  let expectHeading = true
  let matchCount = 0
  let linesTruncated = false
  for (const line of lines) {
    if (line === '') {
      expectHeading = true
      current = undefined
      continue
    }
    if (expectHeading) {
      currentPath = line
      expectHeading = false
      current = undefined
      continue
    }
    if (line === '--') {
      current = undefined
      continue
    }
    const numbered = /^(\d+)([:-])/.exec(line)
    if (!numbered || currentPath === undefined) continue
    const isMatch = numbered[2] === ':'
    if (isMatch) matchCount += 1
    const clipped = clipLine(line.slice(numbered[0].length), request.maxLineLength)
    if (clipped.truncated) linesTruncated = true
    const lineNumber = Number(numbered[1])
    if (!current) {
      current = { displayPath: currentPath, lineNumber, lines: [] }
      groups.push(current)
    }
    if (isMatch && !current.lines.some(existing => existing.isMatch)) current.lineNumber = lineNumber
    current.lines.push({ lineNumber, text: clipped.text, isMatch })
  }

  // git 按它自己的顺序出结果；和本机一样先排好序，再取前 limit 条命中
  const matches = groups
    .filter(group => group.lines.some(line => line.isMatch))
    .sort((left, right) => compareStable(left.displayPath, right.displayPath) || left.lineNumber - right.lineNumber)
  let chars = 0
  let keptMatches = 0
  let budgetReached = outputCut
  const kept: WorkerGrepMatch[] = []
  for (const match of matches) {
    if (keptMatches >= request.limit) break
    const lines: WorkerGrepMatch['lines'] = []
    for (const line of match.lines) {
      if (line.isMatch && keptMatches >= request.limit) break
      if (line.isMatch) keptMatches += 1
      lines.push(line)
    }
    const trimmed = { ...match, lines }
    chars += grepMatchCost(trimmed)
    if (chars > request.maxResultChars) {
      budgetReached = true
      break
    }
    kept.push(trimmed)
  }
  return {
    matches: kept,
    matchLimitReached: matchCount >= request.limit,
    linesTruncated,
    resultBudgetReached: budgetReached
  }
}

async function cloudGrep(
  env: ExecutionEnv,
  request: SearchWorkerRequest,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<WorkerGrepResult> {
  const empty: WorkerGrepResult = {
    operation: 'grep',
    matches: [],
    matchLimitReached: false,
    scanLimitReached: false,
    largeFilesSkipped: 0,
    linesTruncated: false,
    resultBudgetReached: false
  }
  const kind = await rootKind(env, request.rootPath, signal)
  const glob = request.glob ? createGlobMatcher(request.glob) : undefined
  let cwd: string
  let scope: string
  let pathspecs: string[]
  if (kind === 'file') {
    // 单个文件：本机那份不看忽略规则，这里用 --no-index 也不看
    const name = posix.basename(request.rootPath)
    if (isHardDeniedCredentialName(name)) return empty
    if (glob && !glob(request.rootDisplayName, request.rootDisplayName)) return empty
    cwd = posix.dirname(request.rootPath)
    scope = `scope='--no-index'`
    pathspecs = [`:(literal)${name}`]
  } else {
    cwd = request.rootPath
    scope = request.includeIgnored
      ? `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then scope='--untracked --no-exclude-standard'; else scope='--no-index'; fi`
      : `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then scope='--untracked'; else scope='--no-index --exclude-standard'; fi`
    pathspecs = [...(request.glob ? globPathspecs(request.glob) : ['.']), ':(exclude,glob,icase)**/.env*']
  }
  const flags = [
    '-n', '-I', '--heading', '--break', '--color=never',
    request.ignoreCase ? '-i' : '',
    request.literal ? '-F' : '-P',
    request.contextLines ? `-C ${request.contextLines}` : ''
  ].filter(Boolean).join(' ')
  const pattern = request.pattern ?? ''
  const script = [
    `cd -- ${shellQuote(cwd)} || exit 3`,
    scope,
    `git -c core.quotePath=false grep $scope ${flags} -e ${shellQuote(pattern)} -- ${pathspecs.map(shellQuote).join(' ')} | cut -b1-${GREP_LINE_BYTES} | head -c ${GREP_OUTPUT_BYTES}`,
    // 0 = 有命中，1 = 没命中；141 = 输出够了 head 先收工；再往上是 git 报错（正则写错、pathspec 不对）
    `status=\${PIPESTATUS[0]}`,
    `if [ "$status" -gt 1 ] && [ "$status" -ne 141 ]; then exit 2; fi`
  ].join('\n')
  const { stdout, stderr, exitCode } = await run(env, script, signal, timeoutMs)
  if (exitCode === 3) throw new Error('Cannot enter directory: ' + cwd)
  if (exitCode !== 0) throw failure(stderr, 'Search failed')
  const outputCut = Buffer.byteLength(stdout) >= GREP_OUTPUT_BYTES - 4
  return {
    ...empty,
    ...parseGitGrepOutput(stdout, request, outputCut)
  }
}

interface ListedEntry {
  kind: 'file' | 'directory' | 'other'
  relativePath: string
}

/** 读「类型字母 空格 相对路径」以 \0 分隔的清单；git 模式下只有文件，目录从路径里补出来 */
export function parseListing(raw: string, fromGit: boolean): ListedEntry[] {
  const entries: ListedEntry[] = []
  const directories = new Set<string>()
  for (const record of raw.split('\0')) {
    if (!record) continue
    if (fromGit) {
      entries.push({ kind: 'file', relativePath: record })
      let parent = posix.dirname(record)
      while (parent !== '.' && !directories.has(parent)) {
        directories.add(parent)
        parent = posix.dirname(parent)
      }
      continue
    }
    const type = record[0]
    const relativePath = record.slice(2).replace(/^\.\//, '')
    if (!relativePath) continue
    entries.push({ kind: type === 'd' ? 'directory' : type === 'f' ? 'file' : 'other', relativePath })
  }
  directories.forEach(directory => entries.push({ kind: 'directory', relativePath: directory }))
  return entries
}

async function listRemote(
  env: ExecutionEnv,
  rootPath: string,
  mode: 'tree' | 'tree-with-ignored' | 'children',
  maxEntries: number,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<{ entries: ListedEntry[]; limitReached: boolean }> {
  // 不用 GNU 专有的 -printf：同一段脚本在 macOS 上也能跑，单测才能拿本机 worker 对照
  const tagged = `-type d -exec printf 'd %s\\0' {} + -o -exec printf 'f %s\\0' {} +`
  const findTree = `find . -mindepth 1 -name .git -prune -o ${tagged}`
  const producer = mode === 'children'
    ? `echo find; find . -mindepth 1 -maxdepth 1 ${tagged}`
    : mode === 'tree'
      ? `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo git; git -c core.quotePath=false ls-files -z -co --exclude-standard; else echo find; ${findTree}; fi`
      : `echo find; ${findTree}`
  const script = [
    `cd -- ${shellQuote(rootPath)} || exit 3`,
    `out=$(mktemp) || exit 4`,
    `{ ${producer}; } 2>/dev/null | head -c ${LISTING_MAX_BYTES} > "$out"`,
    `printf '%s' "$out"`
  ].join('\n')
  const { stdout, stderr, exitCode } = await run(env, script, signal, timeoutMs)
  if (exitCode === 3) throw new Error('Cannot enter directory: ' + rootPath)
  if (exitCode !== 0) throw failure(stderr, 'Listing failed')
  const listingPath = stdout.trim()
  const read = await env.readTextFile(listingPath, signal)
  void env.remove(listingPath, { force: true })
  if (!read.ok) throw new Error('Cannot read listing: ' + read.error.message)
  const newline = read.value.indexOf('\n')
  const source = read.value.slice(0, newline)
  const entries = parseListing(read.value.slice(newline + 1), source === 'git')
  const limitReached = entries.length > maxEntries || Buffer.byteLength(read.value) >= LISTING_MAX_BYTES
  return { entries: entries.slice(0, maxEntries), limitReached }
}

function isDenied(relativePath: string): boolean {
  return relativePath.split('/').some(isHardDeniedCredentialName)
}

/** 排好序、取前 limit 个，再按本机同一个字数预算裁掉尾巴 */
function keepSorted(values: string[], limit: number, maxChars: number): { items: string[]; budgetReached: boolean } {
  const sorted = [...values].sort(compareStable).slice(0, limit)
  let chars = 0
  for (let index = 0; index < sorted.length; index++) {
    chars += sorted[index].length + 1
    if (chars > maxChars) return { items: sorted.slice(0, index), budgetReached: true }
  }
  return { items: sorted, budgetReached: false }
}

async function cloudFind(
  env: ExecutionEnv,
  request: SearchWorkerRequest,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<WorkerFindResult> {
  const matches = createGlobMatcher(request.pattern ?? '')
  if (await rootKind(env, request.rootPath, signal) !== 'directory') throw new Error('Not a directory: ' + request.rootPath)
  const listed = await listRemote(
    env,
    request.rootPath,
    request.includeIgnored ? 'tree-with-ignored' : 'tree',
    request.maxTraversedEntries,
    signal,
    timeoutMs
  )
  const found = listed.entries
    .filter(entry => !isDenied(entry.relativePath) && matches(entry.relativePath, posix.basename(entry.relativePath)))
    .map(entry => entry.relativePath + (entry.kind === 'directory' ? '/' : ''))
  const kept = keepSorted(found, request.limit, request.maxResultChars)
  return {
    operation: 'find',
    matches: kept.items,
    resultLimitReached: found.length >= request.limit,
    scanLimitReached: listed.limitReached,
    resultBudgetReached: kept.budgetReached
  }
}

async function cloudLs(
  env: ExecutionEnv,
  request: SearchWorkerRequest,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<WorkerLsResult> {
  if (await rootKind(env, request.rootPath, signal) !== 'directory') throw new Error('Not a directory: ' + request.rootPath)
  const listed = await listRemote(env, request.rootPath, 'children', request.maxTraversedEntries, signal, timeoutMs)
  const names = listed.entries
    .filter(entry => !isHardDeniedCredentialName(entry.relativePath))
    .map(entry => entry.relativePath + (entry.kind === 'directory' ? '/' : ''))
  const kept = keepSorted(names, request.limit, request.maxResultChars)
  return {
    operation: 'ls',
    entries: kept.items,
    entryLimitReached: names.length >= request.limit,
    resultBudgetReached: kept.budgetReached
  }
}

export const cloudSearchBackend: OpenPipalSearchBackend = async (request, context, signal, timeoutMs) => {
  if (signal?.aborted) throw new Error('Operation aborted')
  switch (request.operation) {
    case 'grep': return cloudGrep(context.env, request, signal, timeoutMs)
    case 'find': return cloudFind(context.env, request, signal, timeoutMs)
    case 'ls': return cloudLs(context.env, request, signal, timeoutMs)
  }
}
