import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createRendererI18n } from '../../src/renderer/src/i18n'
import {
  BUILT_IN_CLI_TRANSLATION_KEYS,
  resolveCliToolDisplay,
} from '../../src/renderer/src/i18n/cliToolDisplay'

const read = (path: string): string => readFileSync(resolve(path), 'utf8')

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

describe('renderer Tools and Skills Hub i18n', () => {
  it('serves English and Chinese product chrome with identical dynamic values', async () => {
    const english = await createRendererI18n('en')
    const chinese = await createRendererI18n('zh-CN')
    const dynamicName = '用户 Skill / أداة 🔧'

    expect(english.t('toolsHub.title')).toBe('Plugins')
    expect(english.t('toolsHub.mcp.needsAuthorization')).toContain('Authorization required')
    expect(english.t('toolsHub.cli.installedCount', { count: 2 })).toBe('2 installed')
    expect(english.t('toolsHub.plugins.overwritePrompt', { names: dynamicName })).toContain(dynamicName)
    expect(english.t('toolsHub.skills.pluginOriginTitle', { name: dynamicName })).toContain(dynamicName)
    expect(english.t('toolsHub.skills.fileCount', { count: 1 })).toBe('1 file')

    expect(chinese.t('toolsHub.title')).toBe('插件')
    expect(chinese.t('toolsHub.skills.importSelected', { count: 2 })).toBe('导入 2 个技能')
    expect(chinese.t('toolsHub.plugins.byAuthor', { author: dynamicName })).toContain(dynamicName)
  })

  it('removes migrated Chinese UI literals from production code', () => {
    const production = stripComments([
      read('src/renderer/src/components/ToolsHub.tsx'),
      read('src/renderer/src/components/SkillsHub.tsx'),
    ].join('\n'))

    expect(production).not.toMatch(/[\u3400-\u9fff\uf900-\ufaff]/u)
  })

  it('keeps protocol fields and external content outside translation calls', () => {
    const tools = read('src/renderer/src/components/ToolsHub.tsx')
    const skills = read('src/renderer/src/components/SkillsHub.tsx')

    expect(tools).toContain("return { command: 'npx', args: ['-y', formPackage.trim()], env }")
    expect(tools).toContain("return { command: formCommand.trim(), args: formArgs.trim() ? formArgs.trim().split(/\\s+/) : [], env }")
    expect(tools).toContain("s.error || t('toolsHub.mcp.connectionFailed')")
    expect(tools).toContain("installMsg.raw || (installMsg.key ? t(installMsg.key, installMsg.values) : '')")
    expect(tools).toContain("p.warnings.join('; ')")
    expect(tools).toContain('{tool.command}')
    expect(tools).toContain('{tool.display.name}')
    expect(tools).toContain('{tool.display.description}')
    expect(tools).toContain('resolveCliToolDisplay(tool, key => t(key))')

    expect(skills).toContain('{skill.name}')
    expect(skills).toContain('{skill.description}')
    expect(skills).toContain('{c.name}')
    expect(skills).toContain('{c.description}')
    expect(skills).toContain("error.raw || (error.key ? t(error.key, error.values) : '')")
    expect(skills).toContain("<Markdown content={selectedNode.content || ''} />")
    expect(skills).toContain("<code>{selectedNode.content || ''}</code>")
    expect(skills).toContain('{selectedNode.path}')
  })

  it('keeps tabs, switches, dialogs, file selection, and icon actions accessible', () => {
    const tools = read('src/renderer/src/components/ToolsHub.tsx')
    const skills = read('src/renderer/src/components/SkillsHub.tsx')

    expect(tools).toContain('role="tablist"')
    expect(tools).toContain('role="tab"')
    expect(tools).toContain('aria-selected={activeTab === tab.key}')
    // 开关统一走 SkillsHub 里的 Switch：它自己带 role="switch" + aria-checked + aria-label
    expect(skills).toContain('role="switch"')
    expect(skills).toContain('aria-checked={checked}')
    expect(skills).toContain('aria-label={label}')
    expect(tools).toContain('checked={p.enabled}')
    expect(tools).toContain("label={t('toolsHub.plugins.toggleNamed', { name: p.name })}")
    expect(tools).toContain("checked={rule.status !== 'off'}")
    // 图标按钮走 ui/IconButton：label 就是 aria-label（也是悬停提示），必须本地化
    expect(read('src/renderer/src/components/ui/IconButton.tsx')).toContain('aria-label={label}')
    expect(tools).toContain("label={t('toolsHub.mcp.deleteServer'")
    expect(tools).toContain("label={t('toolsHub.cli.deleteTool'")
    expect(tools).toContain("label={t('toolsHub.rules.deleteNamed'")

    expect(skills).toContain('role="dialog"')
    expect(skills).toContain('aria-modal="true"')
    expect(skills).toContain('checked={skill.enabled}')
    expect(skills).toContain("aria-current={selectedFile === f.path ? 'true' : undefined}")
    expect(skills).toContain("label={t('common.actions.close')}")
    expect(skills).toContain("label={t('toolsHub.skills.backToList')}")
    // 点开技能的那块区域键盘聚焦时有环（全 App 同一种聚焦环）
    expect(skills).toContain('focus-visible:[box-shadow:var(--op-focus-ring)]')
  })

  it('allows long translations and external metadata to shrink or wrap at narrow widths', () => {
    const tools = read('src/renderer/src/components/ToolsHub.tsx')
    const skills = read('src/renderer/src/components/SkillsHub.tsx')

    // 页面左右留白交给 ui/Page（窄于 520 时自动收成 16），这里不再各写一套
    expect(tools).toContain('<Page')
    expect(tools).toMatch(/flex flex-col gap-2 sm:flex-row/)
    expect(tools).toContain('min-w-0 flex-1')
    expect(tools).toContain('flex flex-wrap items-center')
    expect(tools).toContain('min-w-0 break-words')
    expect(tools).toContain('block break-all text-sw-sm')
    expect(tools).toContain('truncate')
    expect(tools).toContain('min-w-0 max-w-full')

    // 搜索框和「导入技能」并排：搜索框可以收窄（min-w-0），按钮宽度跟着译文走
    expect(skills).toContain('relative min-w-0 flex-1')
    expect(skills).toContain('flex flex-wrap items-center')
    expect(skills).toContain('min-w-0')
    expect(skills).toContain('break-all')
    expect(skills).toContain('break-words')
    expect(skills).toContain('title={selectedNode.path}')
  })

  it('maps only stable built-in commands and updates their copy with the active locale', async () => {
    const i18n = await createRendererI18n('en')
    const builtIn = {
      command: 'lark-cli',
      name: '飞书 CLI（主进程原值）',
      description: '主进程协议描述',
      builtIn: true,
    }

    expect(Object.keys(BUILT_IN_CLI_TRANSLATION_KEYS).sort()).toEqual([
      'aws', 'az', 'bun', 'convert', 'curl', 'dingtalk', 'docker', 'ffmpeg',
      'gcloud', 'gh', 'git', 'jq', 'lark-cli', 'netlify', 'node', 'npm',
      'ollama', 'pip3', 'pnpm', 'python3', 'supabase', 'vercel', 'wrangler',
    ].sort())
    expect(resolveCliToolDisplay(builtIn, key => i18n.t(key))).toEqual({
      name: 'Lark CLI',
      description: 'Manage Lark messages, calendars, and approvals from the command line',
    })

    await i18n.changeLanguage('zh-CN')
    expect(resolveCliToolDisplay(builtIn, key => i18n.t(key))).toEqual({
      name: '飞书 CLI',
      description: '通过命令行管理飞书或 Lark 的消息、日历和审批',
    })
  })

  it('preserves unknown built-ins and 400-character custom metadata verbatim', async () => {
    const i18n = await createRendererI18n('en')
    const longName = `用户自定义 🔧 ${'界'.repeat(400)}`
    const longDescription = `وصف مخصص ${'x'.repeat(400)}`
    const unknownBuiltIn = {
      command: 'future-openpipal-cli',
      name: longName,
      description: longDescription,
      builtIn: true,
    }
    const custom = { ...unknownBuiltIn, command: '/用户/bin/custom', builtIn: false }

    expect(resolveCliToolDisplay(unknownBuiltIn, key => i18n.t(key))).toEqual({
      name: longName,
      description: longDescription,
    })
    expect(resolveCliToolDisplay(custom, key => i18n.t(key))).toEqual({
      name: longName,
      description: longDescription,
    })
  })
})
