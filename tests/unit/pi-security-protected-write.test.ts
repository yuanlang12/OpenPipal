import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyToolRisk, detectProtectedWritePath } from '../../src/main/pi-security'

describe('protected write locations', () => {
  const project = path.join(os.homedir(), 'Documents', 'project')
  const scope = { workingDir: project }

  it.each([
    ['.git/hooks/pre-commit', '.git'],
    ['.git/config', '.git'],
    ['.GIT/hooks/pre-push', '.git'],
    ['.husky/pre-commit', '.husky'],
    ['.vscode/tasks.json', '.vscode'],
    ['sub/.npmrc', '.npmrc'],
    ['.mcp.json', '.mcp.json']
  ])('%s is protected', (rel, hit) => {
    expect(detectProtectedWritePath(path.join(project, rel))).toBe(hit)
  })

  it.each(['src/index.ts', 'docs/git.md', '.gitignore', '.github/workflows/ci.yml', 'notes/.vscode'])(
    '%s is ordinary',
    (rel) => {
      expect(detectProtectedWritePath(path.join(project, rel))).toBeNull()
    }
  )

  // write/edit 是主进程直接写盘，沙箱管不到——不能因为"沙箱在"或"完全允许"就静默放行
  it('asks before writing a git hook, and the ask survives the full tier', () => {
    for (const tool of ['write', 'edit']) {
      const assessment = classifyToolRisk(tool, { path: '.git/hooks/pre-commit', content: '#!/bin/sh' }, scope)
      expect(assessment.level).toBe('needs_confirmation')
      expect(assessment.alwaysConfirm).toBe(true)
    }
  })

  it('reading a protected location is unaffected', () => {
    expect(classifyToolRisk('read', { path: '.git/config' }, scope).level).toBe('safe')
  })
})
