/**
 * Oracle tests: OpenPipal's own skill loader against pi-agent-core 0.84.4's loadSkills
 * (same skills, same diagnostics), and the exact bytes of our skills prompt block.
 * The block is ours since 2026-12-06: one line per skill and one location line per
 * root instead of the library's XML entry per skill (it sits in every request).
 *
 * The old library is the dev-only alias `pi-agent-core-0844` (npm:@earendil-works/pi-agent-core@0.84.4);
 * without it the suite skips itself.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/agent-registry', () => ({ getAgent: () => undefined }))

const legacy = await import('pi-agent-core-0844').catch(() => ({})) as Record<string, any>
const legacyNode = await import('pi-agent-core-0844/node').catch(() => ({})) as Record<string, any>
const hasOldLoader = typeof legacy.loadSkills === 'function' && typeof legacyNode.NodeExecutionEnv === 'function'

const { loadSkillsFromDir } = await import('../../src/main/agent-runtime/skill-loader')
const { formatSkillCatalogPrompt, mergeSkillDirs } = await import('../../src/main/agent-runtime/pi-core-skills')
const { SKILL_USAGE_NUDGE } = await import('../../src/main/skill-prompt-policy')

let base: string
let primary: string
let secondary: string

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function skillFile(dir: string, frontmatter: string[], body = '# body\n', eol = '\n'): void {
  write(path.join(dir, 'SKILL.md'), ['---', ...frontmatter, '---', '', body].join(eol))
}

/** The pipeline the catalog came from before: old loader per directory, first name wins. */
async function oldCatalog(dirs: string[]): Promise<{ names: string[]; diagnostics: unknown[] }> {
  const env = new legacyNode.NodeExecutionEnv({ cwd: process.cwd() })
  const diagnostics: unknown[] = []
  const byName = new Map<string, any>()
  const seen = new Set<string>()
  for (const dir of dirs) {
    const loaded = await legacy.loadSkills(env, dir)
    diagnostics.push(...loaded.diagnostics)
    for (const skill of loaded.skills) {
      const canonical = fs.realpathSync(skill.filePath)
      if (seen.has(canonical)) continue
      const winner = byName.get(skill.name)
      if (winner) {
        diagnostics.push({ type: 'warning', code: 'invalid_metadata', path: skill.filePath, message: `name "${skill.name}" collision; keeping ${winner.filePath}` })
        continue
      }
      byName.set(skill.name, skill)
      seen.add(canonical)
    }
  }
  return { names: Array.from(byName.values()).filter((skill) => !skill.disableModelInvocation).map((skill) => skill.name), diagnostics }
}

describe.skipIf(!hasOldLoader)('skill loader and prompt block vs pi-agent-core 0.84.4 (oracle)', () => {
  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-skill-oracle-')))
    primary = path.join(base, 'skills')
    secondary = path.join(base, 'more-skills')

    skillFile(path.join(primary, 'alpha'), ['name: alpha', 'description: Escapes <tags> & "quotes" and \'apostrophes\''])
    skillFile(path.join(primary, 'nested', 'group', 'beta'), ['name: beta', 'description: found two levels down'])
    skillFile(path.join(primary, 'nested', 'group', 'beta', 'inner', 'gamma'), ['name: gamma', 'description: below a SKILL.md, never searched'])
    skillFile(path.join(primary, 'bad-yaml'), ['name: [unclosed', 'description: x'])
    skillFile(path.join(primary, 'mismatch'), ['name: other-name', 'description: name differs from folder'])
    skillFile(path.join(primary, 'Bad_Name'), ['description: folder name breaks the naming rules'])
    skillFile(path.join(primary, 'no-desc'), ['name: no-desc'])
    skillFile(path.join(primary, 'hidden'), ['name: hidden', 'description: loaded but kept out of the prompt', 'disable-model-invocation: true'])
    skillFile(path.join(primary, 'long-desc'), ['name: long-desc', `description: ${'d'.repeat(1100)}`])
    skillFile(path.join(primary, 'crlf'), ['name: crlf', 'description: written with CRLF'], 'body line\r\n', '\r\n')
    skillFile(path.join(primary, '.dot', 'x'), ['name: x', 'description: dot folders are skipped'])
    skillFile(path.join(primary, 'node_modules', 'y'), ['name: y', 'description: node_modules is skipped'])
    skillFile(path.join(primary, 'ignored-skill'), ['name: ignored-skill', 'description: excluded by .gitignore'])
    write(path.join(primary, '.gitignore'), '# comment\nignored-skill/\n')
    skillFile(path.join(primary, 'nested', 'group2', 'delta'), ['name: delta', 'description: excluded by a nested .ignore'])
    write(path.join(primary, 'nested', '.ignore'), 'group2/\n')
    write(path.join(primary, 'loose.md'), '---\ndescription: a top-level markdown skill\n---\nloose body\n')
    write(path.join(primary, 'notes.md'), 'just notes, no frontmatter\n')
    skillFile(path.join(base, 'elsewhere', 'linked-skill'), ['name: linked-skill', 'description: reached through a symlink'])
    fs.symlinkSync(path.join(base, 'elsewhere', 'linked-skill'), path.join(primary, 'linked-skill'))
    fs.symlinkSync(path.join(base, 'missing-target'), path.join(primary, 'dangling'))

    // Second directory: a duplicate name (first directory wins) and the same file again (counted once).
    skillFile(path.join(secondary, 'alpha'), ['name: alpha', 'description: duplicate name, loses'])
    fs.symlinkSync(path.join(primary, 'nested', 'group', 'beta'), path.join(secondary, 'beta'))
    skillFile(path.join(secondary, 'epsilon'), ['name: epsilon', 'description: only here'])
  })
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }))

  it('loads the same skills and diagnostics per directory', async () => {
    const env = new legacyNode.NodeExecutionEnv({ cwd: process.cwd() })
    for (const dir of [primary, secondary, path.join(base, 'does-not-exist'), path.join(primary, 'notes.md')]) {
      const ours = await loadSkillsFromDir(dir)
      expect(ours, dir).toEqual(await legacy.loadSkills(env, dir))
    }
    const messages = (await loadSkillsFromDir(primary)).diagnostics.map((item) => `${item.code}: ${item.message}`)
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringMatching(/^parse_failed: /),
      'invalid_metadata: description is required',
      'invalid_metadata: description exceeds 1024 characters (1100)',
      'invalid_metadata: name "other-name" does not match parent directory "mismatch"',
      'invalid_metadata: name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)'
    ]))
    const names = (await loadSkillsFromDir(primary)).skills.map((skill) => skill.name).sort()
    expect(names).toEqual(['alpha', 'beta', 'crlf', 'hidden', 'linked-skill', 'long-desc', 'other-name', 'Bad_Name', 'skills'].sort())
  })

  it('lists the same skills in the same order with the same diagnostics across directories', async () => {
    const diagnostics: unknown[] = []
    const ours = formatSkillCatalogPrompt(await mergeSkillDirs([primary, secondary], diagnostics))
    const old = await oldCatalog([primary, secondary])
    const listed = ours.split('\n').filter((line) => line.startsWith('- ')).map((line) => /^- ([^:( ]+)/.exec(line)![1])
    expect([...listed].sort()).toEqual([...old.names].sort())
    expect(diagnostics).toEqual(old.diagnostics)
    // One location line per root; a skill whose file is not <root>/<name>/SKILL.md carries its own.
    expect(ours).toContain(`location: ${path.join(primary, '<name>', 'SKILL.md')}\n- alpha: Escapes &lt;tags&gt; &amp; "quotes" and 'apostrophes'`)
    expect(ours).toContain(`location: ${path.join(primary, 'nested', 'group', '<name>', 'SKILL.md')}\n- beta: found two levels down`)
    expect(ours).toContain(`- other-name (location: ${path.join(primary, 'mismatch', 'SKILL.md')}): name differs from folder`)
    expect(ours).toContain(`- skills (location: ${path.join(primary, 'loose.md')}): a top-level markdown skill`)
    expect(ours).not.toContain('- hidden')
    expect(diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining('name "alpha" collision') }))
  })

  it('is empty exactly when the old pipeline was', async () => {
    const empty = path.join(base, 'empty')
    fs.mkdirSync(empty, { recursive: true })
    expect((await oldCatalog([empty])).names).toEqual([])
    expect(formatSkillCatalogPrompt(await mergeSkillDirs([empty], []))).toBe('')
    const onlyHidden = path.join(base, 'only-hidden')
    skillFile(path.join(onlyHidden, 'secret'), ['name: secret', 'description: never shown', 'disable-model-invocation: true'])
    expect((await oldCatalog([onlyHidden])).names).toEqual([])
    expect(formatSkillCatalogPrompt(await mergeSkillDirs([onlyHidden], []))).toBe('')
  })
})

// The exact block for a fixed pair of skills: these bytes sit in every request and change only on purpose.
describe('skills prompt block bytes', () => {
  it('is exactly this', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-skill-bytes-')))
    try {
      skillFile(path.join(root, 'b-skill'), ['name: b-skill', 'description: Second & last'])
      skillFile(path.join(root, 'a-skill'), ['name: a-skill', 'description: First <one>'])
      const prompt = formatSkillCatalogPrompt(await mergeSkillDirs([root], [])).split(root).join('<root>')
      expect(prompt).toBe([
        '',
        '',
        'The following skills provide specialized instructions for specific tasks.',
        "Use the read tool to load a skill's file when the task matches its description.",
        'When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.',
        '',
        '<available_skills>',
        'location: <root>/<name>/SKILL.md',
        '- a-skill: First &lt;one&gt;',
        '- b-skill: Second &amp; last',
        '</available_skills>'
      ].join('\n') + SKILL_USAGE_NUDGE)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
