/**
 * Finds skills on disk and words the skills block of the system prompt.
 *
 * The loading rules are the ones OpenPipal's catalog has always followed (Pi 0.84's
 * loader). The prompt block sits in every system prompt, so its bytes change only
 * on purpose (context budget, prompt-cache hits); the oracle test pins them.
 *
 * In a directory:
 * - a `SKILL.md` makes the directory one skill, and nothing below it is searched;
 * - otherwise subdirectories are searched in name order, skipping dot-names and
 *   node_modules, honouring .gitignore / .ignore / .fdignore on the way down;
 * - at the top level only, any other `*.md` with a description in its
 *   frontmatter is a skill too.
 * A skill without a description is dropped; other problems are diagnostics,
 * never errors.
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import ignore, { type Ignore } from 'ignore'
import { parse as parseYaml } from 'yaml'

export interface Skill {
  name: string
  description: string
  /** Body after the frontmatter, trimmed. */
  content: string
  filePath: string
  disableModelInvocation: boolean
}

export interface SkillDiagnostic {
  type: 'warning'
  code: 'file_info_failed' | 'list_failed' | 'read_failed' | 'parse_failed' | 'invalid_metadata'
  message: string
  path: string
}

interface LoadResult {
  skills: Skill[]
  diagnostics: SkillDiagnostic[]
}

type Kind = 'file' | 'directory'
interface Entry {
  name: string
  path: string
  kind: Kind | 'symlink'
}

const MAX_NAME_LENGTH = 64
const MAX_DESCRIPTION_LENGTH = 1024
const IGNORE_FILES = ['.gitignore', '.ignore', '.fdignore']

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function entryKind(stats: Awaited<ReturnType<typeof lstat>>): Entry['kind'] | undefined {
  if (stats.isFile()) return 'file'
  if (stats.isDirectory()) return 'directory'
  if (stats.isSymbolicLink()) return 'symlink'
  return undefined
}

/** A symlink counts as what it points to; a dangling one is silently nothing. */
async function kindOf(entry: Entry, diagnostics: SkillDiagnostic[]): Promise<Kind | undefined> {
  if (entry.kind !== 'symlink') return entry.kind
  let target: string
  try {
    target = await realpath(entry.path)
  } catch (error) {
    if (!isMissing(error)) diagnostics.push({ type: 'warning', code: 'file_info_failed', message: messageOf(error), path: entry.path })
    return undefined
  }
  try {
    const info = await stat(target)
    return info.isFile() ? 'file' : info.isDirectory() ? 'directory' : undefined
  } catch (error) {
    if (!isMissing(error)) diagnostics.push({ type: 'warning', code: 'file_info_failed', message: messageOf(error), path: entry.path })
    return undefined
  }
}

/** The directory itself, or undefined (with a diagnostic unless it simply does not exist). */
async function directoryEntry(dir: string, diagnostics: SkillDiagnostic[]): Promise<Entry | undefined> {
  try {
    const kind = entryKind(await lstat(dir))
    return kind ? { name: path.basename(dir), path: dir, kind } : undefined
  } catch (error) {
    if (!isMissing(error)) diagnostics.push({ type: 'warning', code: 'file_info_failed', message: messageOf(error), path: dir })
    return undefined
  }
}

async function listEntries(dir: string): Promise<Entry[]> {
  const entries: Entry[] = []
  for (const name of await readdir(dir)) {
    const child = path.resolve(dir, name)
    const kind = entryKind(await lstat(child))
    if (kind) entries.push({ name, path: child, kind })
  }
  return entries
}

/** Path of `target` below `root`, with forward slashes, as ignore patterns expect. */
function relativeToRoot(root: string, target: string): string {
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const full = target.replace(/\\/g, '/').replace(/\/+$/, '')
  if (full === base) return ''
  return full.startsWith(`${base}/`) ? full.slice(base.length + 1) : full.replace(/^\/+/, '')
}

/** An ignore-file line re-anchored at the root (the matcher is shared by the whole tree). */
function anchoredPattern(line: string, prefix: string): string | null {
  const trimmed = line.trim()
  if (!trimmed || (trimmed.startsWith('#') && !trimmed.startsWith('\\#'))) return null
  let pattern = line
  let negated = false
  if (pattern.startsWith('!')) {
    negated = true
    pattern = pattern.slice(1)
  } else if (pattern.startsWith('\\!')) {
    pattern = pattern.slice(1)
  }
  if (pattern.startsWith('/')) pattern = pattern.slice(1)
  const anchored = `${prefix}${pattern}`
  return negated ? `!${anchored}` : anchored
}

async function addIgnoreFiles(matcher: Ignore, dir: string, root: string, diagnostics: SkillDiagnostic[]): Promise<void> {
  const relative = relativeToRoot(root, dir)
  const prefix = relative ? `${relative}/` : ''
  for (const name of IGNORE_FILES) {
    const file = path.join(dir, name)
    try {
      if (!(await lstat(file)).isFile()) continue
    } catch (error) {
      if (!isMissing(error)) diagnostics.push({ type: 'warning', code: 'file_info_failed', message: messageOf(error), path: file })
      continue
    }
    let content: string
    try {
      content = await readFile(file, 'utf8')
    } catch (error) {
      diagnostics.push({ type: 'warning', code: 'read_failed', message: messageOf(error), path: file })
      continue
    }
    const patterns = content.split(/\r?\n/)
      .map((line) => anchoredPattern(line, prefix))
      .filter((line): line is string => Boolean(line))
    if (patterns.length > 0) matcher.add(patterns)
  }
}

function splitFrontmatter(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!normalized.startsWith('---')) return { frontmatter: {}, body: normalized }
  const end = normalized.indexOf('\n---', 3)
  if (end === -1) return { frontmatter: {}, body: normalized }
  return {
    frontmatter: (parseYaml(normalized.slice(4, end)) ?? {}) as Record<string, unknown>,
    body: normalized.slice(end + 4).trim()
  }
}

function nameProblems(name: string, parentDirName: string): string[] {
  const problems: string[] = []
  if (name !== parentDirName) problems.push(`name "${name}" does not match parent directory "${parentDirName}"`)
  if (name.length > MAX_NAME_LENGTH) problems.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`)
  if (!/^[a-z0-9-]+$/.test(name)) problems.push('name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)')
  if (name.startsWith('-') || name.endsWith('-')) problems.push('name must not start or end with a hyphen')
  if (name.includes('--')) problems.push('name must not contain consecutive hyphens')
  return problems
}

function descriptionProblems(description: string | undefined): string[] {
  if (!description || description.trim() === '') return ['description is required']
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return [`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`]
  }
  return []
}

async function loadSkillFile(filePath: string, parentDirName: string): Promise<LoadResult> {
  const diagnostics: SkillDiagnostic[] = []
  const declared = path.basename(filePath) === 'SKILL.md'
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    return { skills: [], diagnostics: [{ type: 'warning', code: 'read_failed', message: messageOf(error), path: filePath }] }
  }
  let parsed: ReturnType<typeof splitFrontmatter>
  try {
    parsed = splitFrontmatter(text)
  } catch (error) {
    if (declared) diagnostics.push({ type: 'warning', code: 'parse_failed', message: messageOf(error), path: filePath })
    return { skills: [], diagnostics }
  }
  const { frontmatter, body } = parsed
  const description = typeof frontmatter.description === 'string' ? frontmatter.description : undefined
  // A loose .md at the top level is only a skill if it says what it is for.
  if (!declared && (!description || description.trim() === '')) return { skills: [], diagnostics }
  for (const problem of descriptionProblems(description)) {
    diagnostics.push({ type: 'warning', code: 'invalid_metadata', message: problem, path: filePath })
  }
  const name = (typeof frontmatter.name === 'string' && frontmatter.name) || parentDirName
  for (const problem of nameProblems(name, parentDirName)) {
    diagnostics.push({ type: 'warning', code: 'invalid_metadata', message: problem, path: filePath })
  }
  if (!description || description.trim() === '') return { skills: [], diagnostics }
  return {
    skills: [{
      name,
      description,
      content: body,
      filePath,
      disableModelInvocation: frontmatter['disable-model-invocation'] === true
    }],
    diagnostics
  }
}

async function loadFromDirectory(dir: string, atRoot: boolean, matcher: Ignore, root: string): Promise<LoadResult> {
  const skills: Skill[] = []
  const diagnostics: SkillDiagnostic[] = []
  const self = await directoryEntry(dir, diagnostics)
  if (!self || (await kindOf(self, diagnostics)) !== 'directory') return { skills, diagnostics }
  await addIgnoreFiles(matcher, dir, root, diagnostics)
  let entries: Entry[]
  try {
    entries = await listEntries(dir)
  } catch (error) {
    diagnostics.push({ type: 'warning', code: 'list_failed', message: messageOf(error), path: dir })
    return { skills, diagnostics }
  }

  const declared = entries.find((entry) => entry.name === 'SKILL.md')
  if (declared && (await kindOf(declared, diagnostics)) === 'file' && !matcher.ignores(relativeToRoot(root, declared.path))) {
    const result = await loadSkillFile(declared.path, self.name)
    return { skills: [...skills, ...result.skills], diagnostics: [...diagnostics, ...result.diagnostics] }
  }

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const kind = await kindOf(entry, diagnostics)
    if (!kind) continue
    const relative = relativeToRoot(root, entry.path)
    if (matcher.ignores(kind === 'directory' ? `${relative}/` : relative)) continue
    const result = kind === 'directory'
      ? await loadFromDirectory(entry.path, false, matcher, root)
      : atRoot && entry.name.endsWith('.md')
        ? await loadSkillFile(entry.path, self.name)
        : undefined
    if (!result) continue
    skills.push(...result.skills)
    diagnostics.push(...result.diagnostics)
  }
  return { skills, diagnostics }
}

/** Skills under one directory. A directory that does not exist is simply empty. */
export async function loadSkillsFromDir(dir: string): Promise<LoadResult> {
  const root = path.resolve(dir)
  const diagnostics: SkillDiagnostic[] = []
  const self = await directoryEntry(root, diagnostics)
  if (!self || (await kindOf(self, diagnostics)) !== 'directory') return { skills: [], diagnostics }
  const result = await loadFromDirectory(root, true, ignore(), root)
  return { skills: result.skills, diagnostics: [...diagnostics, ...result.diagnostics] }
}

/** One line of text that cannot close the block it sits in. Quotes stay as they are: nothing here is an attribute. */
function escapeLine(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * The <available_skills> block; empty when no skill may be invoked by the model.
 *
 * One line per skill. Skills laid out the usual way (`<root>/<name>/SKILL.md`) share one `location:` line per root,
 * so the root is spelled once instead of once per skill; any other layout carries its own location on its line.
 * This block sits in every request, so it holds only what is needed to pick a skill and find its file.
 */
export function formatAvailableSkills(skills: Array<Pick<Skill, 'name' | 'description' | 'filePath' | 'disableModelInvocation'>>): string {
  const visible = skills.filter((skill) => !skill.disableModelInvocation)
  if (visible.length === 0) return ''
  const groups = new Map<string, string[]>()
  const elsewhere: string[] = []
  for (const skill of visible) {
    const dir = path.dirname(skill.filePath)
    const regular = path.basename(skill.filePath) === 'SKILL.md' && path.basename(dir) === skill.name
    if (!regular) {
      elsewhere.push(`- ${escapeLine(skill.name)} (location: ${escapeLine(skill.filePath)}): ${escapeLine(skill.description)}`)
      continue
    }
    const pattern = path.join(path.dirname(dir), '<name>', 'SKILL.md')
    const lines = groups.get(pattern) ?? []
    lines.push(`- ${escapeLine(skill.name)}: ${escapeLine(skill.description)}`)
    groups.set(pattern, lines)
  }
  return [
    'The following skills provide specialized instructions for specific tasks.',
    "Use the read tool to load a skill's file when the task matches its description.",
    'When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.',
    '',
    '<available_skills>',
    ...Array.from(groups).flatMap(([pattern, lines]) => [`location: ${pattern}`, ...lines]),
    ...elsewhere,
    '</available_skills>'
  ].join('\n')
}
