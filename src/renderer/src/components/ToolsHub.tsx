import { useState, useEffect, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, Trash2, Loader2, CheckCircle, XCircle, FolderOpen, GitBranch, AlertTriangle, ShieldCheck, Search } from 'lucide-react'
import { SkillsHub, Switch, ConfirmDelete, LIST_CARD, LIST_ROW } from './SkillsHub'
import { Button, EmptyState, IconButton, Page } from './ui'
import { resolveCliToolDisplay } from '../i18n/cliToolDisplay'
import { toDisplayError, type DisplayError } from '../utils/mainError'
import { useHookStore } from '../stores/hookStore'
import { useAppStore, type ToolsHubTab } from '../stores/appStore'
import { LOCAL_RULES_PLUGIN } from '../../../shared/hook-contract'
import { HubItemsList, HubRow } from './tools-hub/HubItemsList'
import { AppsList } from './tools-hub/AppsList'
import { ItemIcon } from './icon-mark/ItemIcon'
import { BUILTIN_CLI_ICONS } from '../../../shared/icon-mark-builtins'
import { useAppsStore } from '../stores/appsStore'
import type { HookEntry } from '../types'

// 概念口径:「插件」=Agent Plugins 标准包(技能+工具的集合);「工具」=MCP 服务器+CLI;「技能」=SKILL.md;
// 「规则」=对话里定下、代码强制执行的 hook(全局的存在 local-rules 插件里,某个 Agent 的存在它自己目录里)
// 按"对你有什么用"分：插件包不是一类，是"一次装进来的一包东西"，在「全部」里占一行
const TABS: { key: ToolsHubTab; labelKey: string }[] = [
  { key: 'all', labelKey: 'toolsHub.tabs.all' },
  { key: 'apps', labelKey: 'toolsHub.tabs.apps' },
  { key: 'skills', labelKey: 'toolsHub.tabs.skills' },
  { key: 'tools', labelKey: 'toolsHub.tabs.tools' },
  { key: 'rules', labelKey: 'toolsHub.tabs.rules' },
]

export function ToolsHub() {
  const { t } = useTranslation()
  // 标签状态住在 appStore：对话胶囊的「查看」要能直达「规则」
  const activeTab = useAppStore(s => s.toolsHubTab)
  const setActiveTab = useAppStore(s => s.setToolsHubTab)
  // 「全部」的搜索和安装按钮摆在页头右边（和标题同一行），所以这两个状态住在这里
  const [query, setQuery] = useState('')
  const [installOpen, setInstallOpen] = useState(false)

  return (
    <Page
      title={t('toolsHub.title')}
      subtitle={t('toolsHub.subtitle')}
      actions={activeTab === 'all' && (
        <>
          <div className="relative w-60">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={t('toolsHub.all.searchPlaceholder')}
              aria-label={t('toolsHub.all.searchPlaceholder')}
              data-testid="hub-search"
              className="op-input pl-8"
            />
          </div>
          <Button icon={<Plus />} onClick={() => setInstallOpen(open => !open)} aria-expanded={installOpen} data-testid="hub-install-toggle">
            {t('toolsHub.plugins.installTitle')}
          </Button>
        </>
      )}
      toolbar={(
        // 一排胶囊，当前那个垫一块浅底；第一个和标题左边对齐。五个在 400 宽下也放得下，放不下时横向滚
        <div role="tablist" aria-label={t('toolsHub.tabListLabel')} className="flex gap-1 overflow-x-auto op-no-scrollbar">
          {TABS.map(tab => (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === tab.key}
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className="h-8 shrink-0 rounded-full px-3 text-sw-base font-medium text-ink-tertiary transition-colors hover:text-ink-primary focus-visible:outline-none focus-visible:[box-shadow:var(--op-focus-ring)] aria-selected:bg-[var(--bg-muted)] aria-selected:text-ink-primary"
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>
      )}
    >
      {activeTab === 'all' && <PluginsTab query={query} installOpen={installOpen} />}
      {activeTab === 'apps' && <AppsList />}
      {activeTab === 'tools' && <McpToolsTab />}
      {activeTab === 'skills' && <SkillsHub />}
      {activeTab === 'rules' && <RulesTab />}
    </Page>
  )
}

// ---- types ----

interface McpServerStatus {
  name: string
  // 二选一:stdio(command)或 remote(url)
  config: {
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    oauth?: boolean
  }
  connected: boolean
  toolCount: number
  builtIn: boolean
  error?: string
  oauthState?: 'authorized' | 'needs-auth'
  /** 由 Agent Plugins 插件提供时为插件名 */
  pluginName?: string
  /** server 自己声明的图标（内嵌图片） */
  icon?: string
}

interface CliToolInfo {
  name: string
  command: string
  description: string
  category: string
  builtIn: boolean
  installed?: boolean
  version?: string
}

interface EnvRow { key: string; value: string }

// ---- McpToolsTab:MCP 服务器 + CLI 工具管理(曾用名 PluginsTab,"插件"一词已让位给 Agent Plugins 标准包) ----

function McpToolsTab() {
  const { t } = useTranslation()
  const [servers, setServers] = useState<McpServerStatus[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  // form state
  const [formType, setFormType] = useState<'npm' | 'custom' | 'remote'>('npm')
  const [formName, setFormName] = useState('')
  const [formPackage, setFormPackage] = useState('')
  const [formCommand, setFormCommand] = useState('')
  const [formArgs, setFormArgs] = useState('')
  const [formEnv, setFormEnv] = useState<EnvRow[]>([])
  const [formUrl, setFormUrl] = useState('')
  const [formHeaders, setFormHeaders] = useState<EnvRow[]>([])
  const [formOAuth, setFormOAuth] = useState(false)
  const [authorizingName, setAuthorizingName] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<{ ok: boolean; toolCount?: number; error?: string } | null>(null)
  const [isTesting, setIsTesting] = useState(false)
  const [isSaving, setIsSaving] = useState(false)

  const load = useCallback(async () => {
    setIsLoading(true)
    const result = await window.api.listMcpServers()
    setServers(result)
    setIsLoading(false)
  }, [])

  useEffect(() => {
    load()
    // 窗口解锁后 MCP 连接在后台并行进行，之前"mount 时查一次"的假设(连接必然先于窗口)不再成立——
    // 订阅渐进就绪推送，每个 server 连接完成(成败都算)就刷新列表
    if (!window.api?.onMcpServersUpdated) return
    const unsub = window.api.onMcpServersUpdated((status: McpServerStatus[]) => setServers(status))
    return unsub
  }, [load])

  // 从 npm 包名推导服务器名
  const deriveName = (pkg: string) => pkg.split('/').pop()?.replace(/[^a-z0-9-]/gi, '-') || ''

  const handlePackageChange = (pkg: string) => {
    setFormPackage(pkg)
    if (!formName || formName === deriveName(formPackage)) {
      setFormName(deriveName(pkg))
    }
    setTestResult(null)
  }

  const buildConfig = () => {
    if (formType === 'remote') {
      const headers: Record<string, string> = {}
      for (const row of formHeaders) {
        if (row.key.trim()) headers[row.key.trim()] = row.value
      }
      const cfg: any = { url: formUrl.trim(), headers }
      if (formOAuth) cfg.oauth = true
      return cfg
    }
    const env: Record<string, string> = {}
    for (const row of formEnv) {
      if (row.key.trim()) env[row.key.trim()] = row.value
    }
    if (formType === 'npm') {
      return { command: 'npx', args: ['-y', formPackage.trim()], env }
    }
    return { command: formCommand.trim(), args: formArgs.trim() ? formArgs.trim().split(/\s+/) : [], env }
  }

  const handleTest = async () => {
    setIsTesting(true)
    setTestResult(null)
    const result = await window.api.testMcpServer(buildConfig())
    setTestResult(result)
    setIsTesting(false)
  }

  const handleSave = async () => {
    const name = formName.trim()
    if (!name) return
    setIsSaving(true)
    await window.api.addMcpServer(name, buildConfig())
    setIsSaving(false)
    resetForm()
    await load()
  }

  const handleDelete = async (name: string) => {
    await window.api.removeMcpServer(name)
    setConfirmDelete(null)
    await load()
  }

  const resetForm = () => {
    setShowForm(false)
    setFormType('npm')
    setFormName('')
    setFormPackage('')
    setFormCommand('')
    setFormArgs('')
    setFormEnv([])
    setFormUrl('')
    setFormHeaders([])
    setFormOAuth(false)
    setTestResult(null)
  }

  const handleAuthorize = async (name: string) => {
    setAuthorizingName(name)
    const r = await window.api.authorizeMcpServer?.(name)
    setAuthorizingName(null)
    if (r?.error) alert(t('toolsHub.mcp.authorizationFailed', { error: r.errorKey ? t(r.errorKey, r.errorParams) : r.error }))
    await load()
  }

  const handleRevoke = async (name: string) => {
    await window.api.revokeMcpServerAuth?.(name)
    setConfirmDelete(null)
    await load()
  }

  const hasRequiredInput = (
    formType === 'npm' ? !!formPackage.trim() :
    formType === 'custom' ? !!formCommand.trim() :
    !!formUrl.trim()
  )
  const canSave = !!formName.trim() && hasRequiredInput && !isSaving

  return (
    <div className="space-y-6">
      {/* MCP 服务器区块 */}
      <section>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="op-section-label">{t('toolsHub.mcp.title')}</h2>
          {!showForm && (
            <Button size="sm" icon={<Plus />} onClick={() => setShowForm(true)}>
              {t('common.actions.add')}
            </Button>
          )}
        </div>

        {/* 服务器列表 */}
        {isLoading ? (
          <LoadingLine label={t('common.status.loading')} />
        ) : servers.length === 0 && !showForm ? (
          <div className="op-card">
            <EmptyState title={t('toolsHub.mcp.empty')} hint={t('toolsHub.mcp.emptyHint')} />
          </div>
        ) : servers.length > 0 ? (
          <div className={LIST_CARD}>
            {servers.map(s => (
              <div key={s.name} className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 ${LIST_ROW}`}>
                {/* 图标右下角那个点是状态 */}
                <ItemIcon icon={s.icon} seed={`server:${s.name}`} name={s.name} status={s.connected ? 'ok' : s.oauthState === 'needs-auth' ? 'warn' : 'error'} />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sw-base font-medium text-ink-primary" title={s.name}>{s.name}</span>
                    {s.builtIn && <span className="sw-badge">{t('toolsHub.badges.builtIn')}</span>}
                    {s.pluginName && <span className="sw-badge inline-block min-w-0 max-w-full truncate" title={t('toolsHub.mcp.providedByPluginTitle', { name: s.pluginName })}>{t('toolsHub.badges.pluginWithName', { name: s.pluginName })}</span>}
                    {s.config.url && <span className="sw-badge">{t('toolsHub.badges.remote')}</span>}
                    {s.config.oauth && <span className="sw-badge">OAuth</span>}
                  </div>
                  <span className={`block break-all text-sw-sm ${s.connected ? 'text-ink-tertiary' : s.oauthState === 'needs-auth' ? 'text-warning' : 'text-danger'}`}>
                    {s.connected ? t('toolsHub.counts.tools', { count: s.toolCount }) :
                     s.oauthState === 'needs-auth' ? t('toolsHub.mcp.needsAuthorization') :
                     (s.error || t('toolsHub.mcp.connectionFailed'))}
                  </span>
                </div>
                {/* OAuth 操作按钮 */}
                {s.config.oauth && !s.connected && (
                  <Button size="sm" onClick={() => handleAuthorize(s.name)} disabled={authorizingName === s.name}>
                    {authorizingName === s.name ? t('toolsHub.mcp.waitingForBrowser') : t('toolsHub.mcp.authorize')}
                  </Button>
                )}
                {s.config.oauth && s.connected && (
                  <Button size="sm" variant="ghost" onClick={() => handleRevoke(s.name)} title={t('toolsHub.mcp.revokeTitle')}>
                    {t('toolsHub.mcp.revoke')}
                  </Button>
                )}
                {/* 删除按钮(插件提供的 server 生命周期随插件走,这里不给删除入口) */}
                {!s.builtIn && !s.pluginName && (
                  confirmDelete === s.name ? (
                    <ConfirmDelete
                      prompt={t('common.confirmDelete')}
                      confirmLabel={t('common.actions.delete')}
                      onConfirm={() => handleDelete(s.name)}
                      onCancel={() => setConfirmDelete(null)}
                    />
                  ) : (
                    <IconButton
                      size="sm"
                      icon={<Trash2 />}
                      label={t('toolsHub.mcp.deleteServer', { name: s.name })}
                      onClick={() => { setConfirmDelete(s.name); setTimeout(() => setConfirmDelete(null), 4000) }}
                    />
                  )
                )}
              </div>
            ))}
          </div>
        ) : null}

        {/* 添加表单 */}
        {showForm && (
          <div className="op-card op-card-pad op-enter mt-3 space-y-3">
            {/* 类型选择 */}
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {(['npm', 'custom', 'remote'] as const).map(type => (
                <label key={type} className="flex cursor-pointer items-center gap-2">
                  <input type="radio" checked={formType === type} onChange={() => { setFormType(type); setTestResult(null) }}
                    className="accent-brand-500" />
                  <span className="text-sw-base text-ink-primary">
                    {type === 'npm' ? t('toolsHub.mcp.types.npm') : type === 'custom' ? t('toolsHub.mcp.types.custom') : t('toolsHub.mcp.types.remote')}
                  </span>
                </label>
              ))}
            </div>

            {formType === 'npm' ? (
              <div>
                <label className={FIELD_LABEL}>{t('toolsHub.mcp.packageName')}</label>
                <input
                  value={formPackage}
                  onChange={e => handlePackageChange(e.target.value)}
                  placeholder={t('toolsHub.mcp.packagePlaceholder')}
                  className="op-input"
                />
                <p className={FIELD_HINT}>{t('toolsHub.mcp.packageRunHint')}</p>
              </div>
            ) : formType === 'custom' ? (
              <div className="space-y-3">
                <div>
                  <label className={FIELD_LABEL}>{t('toolsHub.mcp.command')}</label>
                  <input value={formCommand} onChange={e => { setFormCommand(e.target.value); setTestResult(null) }}
                    placeholder={t('toolsHub.mcp.commandPlaceholder')}
                    className="op-input" />
                </div>
                <div>
                  <label className={FIELD_LABEL}>{t('toolsHub.mcp.arguments')}</label>
                  <input value={formArgs} onChange={e => setFormArgs(e.target.value)}
                    placeholder={t('toolsHub.mcp.argumentsPlaceholder')}
                    className="op-input" />
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div>
                  <label className={FIELD_LABEL}>{t('toolsHub.mcp.serverUrl')}</label>
                  <input value={formUrl} onChange={e => { setFormUrl(e.target.value); setTestResult(null) }}
                    placeholder={t('toolsHub.mcp.serverUrlPlaceholder')}
                    className="op-input" />
                  <p className={FIELD_HINT}>{t('toolsHub.mcp.remoteHint')}</p>
                </div>
                <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-3 transition-colors hover:bg-[var(--sw-list-hover)]">
                  <input type="checkbox" checked={formOAuth} onChange={e => { setFormOAuth(e.target.checked); setTestResult(null) }}
                    className="sw-checkbox mt-0.5" />
                  <div className="flex-1">
                    <div className="text-sw-base font-medium text-ink-primary">{t('toolsHub.mcp.useOAuth')}</div>
                    <p className="mt-0.5 text-sw-sm text-ink-tertiary">{t('toolsHub.mcp.oauthHint')}</p>
                  </div>
                </label>
              </div>
            )}

            {/* 服务器名称 */}
            <div>
              <label className={FIELD_LABEL}>{t('toolsHub.mcp.serverName')}</label>
              <input value={formName} onChange={e => setFormName(e.target.value)}
                placeholder={t('toolsHub.mcp.serverNamePlaceholder')}
                className="op-input" />
            </div>

            {/* 环境变量(stdio) / Headers(remote) */}
            {formType !== 'remote' ? (
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-sw-sm font-medium text-ink-secondary">{t('toolsHub.mcp.environmentVariables')}</label>
                  <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => setFormEnv(prev => [...prev, { key: '', value: '' }])}>
                    {t('common.actions.add')}
                  </Button>
                </div>
                {formEnv.map((row, i) => (
                  <div key={i} className="mb-1.5 flex flex-col gap-2 sm:flex-row sm:items-center">
                    <input value={row.key} onChange={e => setFormEnv(prev => prev.map((r, j) => j === i ? { ...r, key: e.target.value } : r))}
                      placeholder="KEY"
                      className="op-input op-input-sm min-w-0 flex-1 font-mono" />
                    <input value={row.value} onChange={e => setFormEnv(prev => prev.map((r, j) => j === i ? { ...r, value: e.target.value } : r))}
                      placeholder="VALUE"
                      className="op-input op-input-sm min-w-0 flex-1 font-mono" />
                    <IconButton size="sm" icon={<Trash2 />} label={t('toolsHub.mcp.removeEnvironmentRow')} onClick={() => setFormEnv(prev => prev.filter((_, j) => j !== i))} className="self-end sm:self-center" />
                  </div>
                ))}
              </div>
            ) : (
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-sw-sm font-medium text-ink-secondary">{t('toolsHub.mcp.httpHeaders')}</label>
                  <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => setFormHeaders(prev => [...prev, { key: '', value: '' }])}>
                    {t('common.actions.add')}
                  </Button>
                </div>
                {formHeaders.map((row, i) => (
                  <div key={i} className="mb-1.5 flex flex-col gap-2 sm:flex-row sm:items-center">
                    <input value={row.key} onChange={e => setFormHeaders(prev => prev.map((r, j) => j === i ? { ...r, key: e.target.value } : r))}
                      placeholder="Authorization"
                      className="op-input op-input-sm min-w-0 flex-1 font-mono" />
                    <input value={row.value} onChange={e => setFormHeaders(prev => prev.map((r, j) => j === i ? { ...r, value: e.target.value } : r))}
                      placeholder="Bearer ${TOKEN_VAR}"
                      className="op-input op-input-sm min-w-0 flex-1 font-mono" />
                    <IconButton size="sm" icon={<Trash2 />} label={t('toolsHub.mcp.removeHeaderRow')} onClick={() => setFormHeaders(prev => prev.filter((_, j) => j !== i))} className="self-end sm:self-center" />
                  </div>
                ))}
                {formHeaders.length === 0 && (
                  <p className="break-words text-sw-sm text-ink-tertiary">{t('toolsHub.mcp.noHeadersHint')}</p>
                )}
              </div>
            )}

            {/* 测试结果 */}
            {testResult && (
              <div className={`flex min-w-0 items-center gap-2 break-all text-sw-sm ${testResult.ok ? 'text-success' : 'text-danger'}`}>
                {testResult.ok
                  ? <><CheckCircle className="h-3.5 w-3.5 shrink-0" /> {t('toolsHub.mcp.testSucceeded', { count: testResult.toolCount })}</>
                  : <><XCircle className="h-3.5 w-3.5 shrink-0" /> {testResult.error
                    ? t('toolsHub.mcp.testFailed', { error: testResult.error })
                    : t('toolsHub.mcp.connectionFailed')}
                  </>
                }
              </div>
            )}

            {/* 操作按钮：主操作在右 */}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button variant="ghost" onClick={resetForm}>{t('common.actions.cancel')}</Button>
              <Button onClick={handleTest} loading={isTesting} disabled={!hasRequiredInput}>
                {t('toolsHub.mcp.testConnection')}
              </Button>
              <Button variant="primary" onClick={handleSave} loading={isSaving} disabled={!canSave}>
                {t('common.actions.save')}
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* CLI 工具区块 */}
      <CliSection />
    </div>
  )
}

/** 表单里的字段名和字段下的小字说明：插件页几张表单共用一个样 */
const FIELD_LABEL = 'mb-1 block text-sw-sm font-medium text-ink-secondary'
const FIELD_HINT = 'mt-1 break-words text-sw-sm text-ink-tertiary'

/** 读列表时的那一行转圈 */
function LoadingLine({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-sw-sm text-ink-tertiary">
      <Loader2 className="h-4 w-4 animate-spin" />
      {label && <span>{label}</span>}
    </div>
  )
}

// ---- CliSection ----

function CliSection() {
  const { t } = useTranslation()
  const [tools, setTools] = useState<CliToolInfo[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const [formCommand, setFormCommand] = useState('')
  const [formName, setFormName] = useState('')
  const [formDesc, setFormDesc] = useState('')
  const [isValidating, setIsValidating] = useState(false)
  const [isInstalled, setIsInstalled] = useState<boolean | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  const load = useCallback(async () => {
    setIsLoading(true)
    const result = await window.api.listCliTools()
    setTools(result)
    setIsLoading(false)
  }, [])

  useEffect(() => { load() }, [load])

  const handleCommandChange = (cmd: string) => {
    setFormCommand(cmd)
    setIsInstalled(null)
    if (cmd.trim()) {
      setIsValidating(true)
      window.api.validateCliTool(cmd.trim()).then((ok: boolean) => {
        setIsInstalled(ok)
        setIsValidating(false)
      })
    }
  }

  const handleSave = async () => {
    if (!formCommand.trim() || !formName.trim()) return
    setIsSaving(true)
    await window.api.addCliTool({ name: formName.trim(), command: formCommand.trim(), description: formDesc.trim() })
    setIsSaving(false)
    setShowForm(false)
    setFormCommand(''); setFormName(''); setFormDesc(''); setIsInstalled(null)
    await load()
  }

  const handleDelete = async (command: string) => {
    await window.api.removeCliTool(command)
    setConfirmDelete(null)
    await load()
  }

  // Resolve product-owned copy during render so changing locale updates the
  // list immediately. Runtime protocol fields and custom metadata stay raw.
  const displayTools = tools.map(tool => ({
    ...tool,
    display: resolveCliToolDisplay(tool, key => t(key)),
  }))
  const installedTools = displayTools.filter(tool => tool.installed)
  const notInstalledTools = displayTools.filter(tool => !tool.installed)

  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="op-section-label">
          {t('toolsHub.cli.title')}
          <span className="ml-2 font-normal">{t('toolsHub.cli.installedCount', { count: installedTools.length })}</span>
        </h2>
        {!showForm && (
          <Button size="sm" icon={<Plus />} onClick={() => setShowForm(true)}>
            {t('common.actions.add')}
          </Button>
        )}
      </div>

      {isLoading ? (
        <LoadingLine label={t('toolsHub.cli.scanning')} />
      ) : (
        <div className="space-y-4">
          {installedTools.length > 0 && (
            <div className={LIST_CARD}>
              {installedTools.map(tool => (
                <div key={tool.command} className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 ${LIST_ROW}`}>
                  <ItemIcon {...BUILTIN_CLI_ICONS[tool.command]} seed={`cli:${tool.command}`} name={tool.display.name} />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                      <code className="truncate font-mono text-sw-sm font-medium text-ink-primary" title={tool.command}>{tool.command}</code>
                      <span className="min-w-0 max-w-full truncate text-sw-sm text-ink-secondary" title={tool.display.name}>{tool.display.name}</span>
                      {tool.builtIn && <span className="sw-badge">{t('toolsHub.badges.builtIn')}</span>}
                    </div>
                    <span className="block break-words text-sw-sm text-ink-tertiary">{tool.display.description}</span>
                  </div>
                  {!tool.builtIn && (
                    confirmDelete === tool.command ? (
                      <ConfirmDelete
                        prompt={t('common.confirmDelete')}
                        confirmLabel={t('common.actions.delete')}
                        onConfirm={() => handleDelete(tool.command)}
                        onCancel={() => setConfirmDelete(null)}
                      />
                    ) : (
                      <IconButton
                        size="sm"
                        icon={<Trash2 />}
                        label={t('toolsHub.cli.deleteTool', { name: tool.display.name })}
                        onClick={() => { setConfirmDelete(tool.command); setTimeout(() => setConfirmDelete(null), 4000) }}
                      />
                    )
                  )}
                </div>
              ))}
            </div>
          )}
          {notInstalledTools.length > 0 && (
            <div>
              <h3 className="op-section-label mb-2">{t('toolsHub.cli.notInstalled')}</h3>
              <div className={LIST_CARD}>
                {notInstalledTools.map(tool => (
                  <div key={tool.command} className={`flex min-h-row items-center gap-3 px-4 py-1 ${LIST_ROW}`}>
                    <ItemIcon {...BUILTIN_CLI_ICONS[tool.command]} seed={`cli:${tool.command}`} name={tool.display.name} size={20} dim />
                    <code className="min-w-0 max-w-[40%] shrink-0 truncate font-mono text-sw-sm text-ink-secondary" title={tool.command}>{tool.command}</code>
                    <span className="min-w-0 flex-1 truncate text-sw-sm text-ink-tertiary" title={tool.display.name}>{tool.display.name}</span>
                    {!tool.builtIn && (
                      <IconButton size="sm" icon={<Trash2 />} label={t('toolsHub.cli.deleteTool', { name: tool.display.name })} onClick={() => handleDelete(tool.command)} />
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {showForm && (
        <div className="op-card op-card-pad op-enter mt-3 space-y-3">
          <div>
            <label className={FIELD_LABEL}>{t('toolsHub.cli.commandName')}</label>
            <div className="relative">
              <input value={formCommand} onChange={e => handleCommandChange(e.target.value)}
                placeholder={t('toolsHub.cli.commandPlaceholder')}
                className="op-input pr-8 font-mono" />
              {formCommand.trim() && (
                <span className="absolute right-2.5 top-1/2 -translate-y-1/2">
                  {isValidating ? <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-tertiary" /> :
                    isInstalled ? <CheckCircle className="h-3.5 w-3.5 text-success" /> :
                    isInstalled === false ? <XCircle className="h-3.5 w-3.5 text-ink-tertiary" /> : null}
                </span>
              )}
            </div>
            {formCommand.trim() && isInstalled === false && !isValidating && (
              <p className={FIELD_HINT}>{t('toolsHub.cli.notInstalledHint')}</p>
            )}
          </div>
          <div>
            <label className={FIELD_LABEL}>{t('toolsHub.cli.displayName')}</label>
            <input value={formName} onChange={e => setFormName(e.target.value)} placeholder={t('toolsHub.cli.displayNamePlaceholder')}
              className="op-input" />
          </div>
          <div>
            <label className={FIELD_LABEL}>{t('toolsHub.cli.description')}</label>
            <input value={formDesc} onChange={e => setFormDesc(e.target.value)} placeholder={t('toolsHub.cli.descriptionPlaceholder')}
              className="op-input" />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => { setShowForm(false); setFormCommand(''); setFormName(''); setFormDesc(''); setIsInstalled(null) }}>
              {t('common.actions.cancel')}
            </Button>
            <Button variant="primary" onClick={handleSave} loading={isSaving} disabled={!formCommand.trim() || !formName.trim()}>
              {t('common.actions.save')}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}

// ---- PluginsTab:Agent Plugins 标准包管理(plugin.json + skills/ + mcp.json) ----

interface PluginInfoUi {
  name: string
  dir: string
  version?: string
  description?: string
  author?: string
  enabled: boolean
  skillNames: string[]
  mcpServerNames: string[]
  hookNames: string[]
  /** 插件自带的 Pal（应用自己的 Pal） */
  agentNames?: string[]
  warnings: string[]
  invalid?: string
}

type PluginInstallSourceUi = { type: 'folder'; path: string } | { type: 'github'; url: string }
type InstalledPluginSummary = { name: string; version?: string; skillCount: number; mcpServerCount: number }
type PluginInstallMessage =
  | { ok: true; installed: InstalledPluginSummary[]; skippedNames: string[] }
  | ({ ok: false } & DisplayError)

function PluginsTab({ query, installOpen }: { query: string; installOpen: boolean }) {
  const { t } = useTranslation()
  const [plugins, setPlugins] = useState<PluginInfoUi[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [githubUrl, setGithubUrl] = useState('')
  const [isInstalling, setIsInstalling] = useState(false)
  const [installMsg, setInstallMsg] = useState<PluginInstallMessage | null>(null)
  const [pendingOverwrite, setPendingOverwrite] = useState<{ source: PluginInstallSourceUi; names: string[] } | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [busyName, setBusyName] = useState<string | null>(null)

  const loadPlugins = useCallback(async () => {
    try {
      const list = await (window.api as any).listPlugins()
      setPlugins(list || [])
    } catch {
      setPlugins([])
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => { loadPlugins() }, [loadPlugins])

  // 插件自带的规则只在卡片上计个数；清单与开关在「规则」标签。对话里定的 local-rules 不是"装的插件"，不在这里列
  const hookEntries = useHookStore(s => s.entries)
  const refreshHooks = useHookStore(s => s.refresh)
  useEffect(() => { void refreshHooks() }, [plugins, refreshHooks])
  const rulesFor = (pluginName: string): HookEntry[] => hookEntries.filter(rule => rule.source.kind === 'plugin' && rule.source.id === pluginName)
  // 一次装进来的一包东西，按「它给了你什么」说：带界面的是应用，其余是工具 / 技能 / 规则——和上面那排筛选是同一套词。
  // 不另起「插件包」这个叫法：用户要找的是应用、技能、工具，不是包
  const apps = useAppsStore(s => s.apps)
  const describe = (p: PluginInfoUi): { app?: (typeof apps)[number]; kinds: Array<'app' | 'tool' | 'skill' | 'rule'>; contents: string } => {
    const ownApps = apps.filter(a => a.pluginName === p.name)
    const appServers = new Set(ownApps.map(a => a.serverName))
    const toolCount = p.mcpServerNames.filter(server => !appServers.has(`${p.name}:${server}`)).length
    const ruleCount = rulesFor(p.name).length
    const kinds: Array<'app' | 'tool' | 'skill' | 'rule'> = [
      ...(ownApps.length ? ['app' as const] : []),
      ...(toolCount ? ['tool' as const] : []),
      ...(p.skillNames.length ? ['skill' as const] : []),
      ...(ruleCount ? ['rule' as const] : [])
    ]
    // 只说有的；这一行本身就是那个应用时不再重复「1 个应用」
    const parts = [
      ...(ownApps.length > 1 ? [t('toolsHub.plugins.parts.apps', { count: ownApps.length })] : []),
      ...(toolCount ? [t('toolsHub.plugins.parts.tools', { count: toolCount })] : []),
      ...(p.skillNames.length ? [t('toolsHub.plugins.parts.skills', { count: p.skillNames.length })] : []),
      ...(ruleCount ? [t('toolsHub.plugins.parts.rules', { count: ruleCount })] : []),
      ...(p.agentNames?.length ? [t('toolsHub.plugins.parts.pals', { count: p.agentNames.length })] : [])
    ]
    return { ...(ownApps.length === 1 ? { app: ownApps[0] } : {}), kinds, contents: parts.join(' · ') }
  }
  const installedPlugins = plugins.filter(p => p.name !== LOCAL_RULES_PLUGIN)

  const runInstall = async (source: PluginInstallSourceUi, overwrite = false) => {
    setIsInstalling(true)
    setInstallMsg(null)
    setPendingOverwrite(null)
    try {
      const res = await (window.api as any).installPlugin(source, overwrite ? { overwrite: true } : undefined)
      if (res.ok) {
        setInstallMsg({
          ok: true,
          installed: res.installed,
          skippedNames: res.skipped.map((s: any) => s.name),
        })
        setGithubUrl('')
        await loadPlugins()
      } else if (res.needsOverwrite) {
        setPendingOverwrite({ source, names: res.conflictNames || [] })
      } else {
        setInstallMsg({ ok: false, ...toDisplayError(res, 'toolsHub.plugins.installFailed') })
      }
    } catch (err: any) {
      setInstallMsg({ ok: false, raw: err?.message || String(err) })
    } finally {
      setIsInstalling(false)
    }
  }

  const handlePickFolder = async () => {
    const paths = await window.api.openFileDialog('folder')
    if (!paths || paths.length === 0) return
    await runInstall({ type: 'folder', path: paths[0] })
  }

  const handleGithubInstall = async () => {
    const url = githubUrl.trim()
    if (!url) return
    await runInstall({ type: 'github', url })
  }

  const handleToggle = async (p: PluginInfoUi) => {
    setBusyName(p.name)
    try {
      await (window.api as any).setPluginDisabled(p.name, p.enabled)
      await loadPlugins()
    } finally {
      setBusyName(null)
    }
  }

  const handleRemove = async (name: string) => {
    setConfirmRemove(null)
    setBusyName(name)
    try {
      const res = await (window.api as any).uninstallPlugin(name)
      if (!res.ok) setInstallMsg({ ok: false, ...toDisplayError(res, 'toolsHub.plugins.uninstallFailed') })
      await loadPlugins()
    } finally {
      setBusyName(null)
    }
  }

  // 插件包的那一行：开关、卸载就在行尾（别的类型点了跳到各自那一类去管）
  const bundleCard = (p: PluginInfoUi) => {
    const about = describe(p)
    // 这一包就是一个应用时，叫它应用的名字、用它的图标；包名、版本、作者收在名字的悬停提示里
    const byline = [p.name, p.version, p.author ? t('toolsHub.plugins.byAuthor', { author: p.author }) : ''].filter(Boolean).join(' · ')
    const detail = p.invalid ? t('toolsHub.plugins.invalid', { reason: p.invalid })
      // 先说它带了什么，再说它是干什么的
      : [about.contents, p.description].filter(Boolean).join(' · ')
    return {
      key: `bundle:${p.name}`,
      text: [about.app?.title, p.name, p.description, p.author].filter(Boolean).join(' '),
      node: (
        <HubRow
          kind="bundle"
          name={about.app ? about.app.title : p.name}
          nameTitle={byline}
          // 这一包就是一个应用时用应用的名字散列：和左栏、「应用」分页里同一个色
          seed={about.app ? about.app.title : `bundle:${p.name}`}
          icon={about.app?.icon}
          glyph={about.app ? undefined : 'package'}
          kinds={about.kinds.map(kind => t(`toolsHub.all.kind.${kind}`))}
          detail={detail}
          warning={!p.invalid && p.warnings.length > 0 ? p.warnings.join('; ') : undefined}
          off={!p.enabled || !!p.invalid}
          trailing={(
            <span className="flex shrink-0 items-center gap-2">
              {confirmRemove === p.name ? (
                <ConfirmDelete
                  prompt={t('toolsHub.plugins.confirmUninstall')}
                  confirmLabel={t('toolsHub.plugins.uninstall')}
                  onConfirm={() => handleRemove(p.name)}
                  onCancel={() => setConfirmRemove(null)}
                />
              ) : (
                <IconButton
                  size="sm"
                  icon={<Trash2 />}
                  label={t('toolsHub.plugins.uninstallNamed', { name: p.name })}
                  onClick={() => { setConfirmRemove(p.name); setTimeout(() => setConfirmRemove(prev => prev === p.name ? null : prev), 4000) }}
                />
              )}
              {!p.invalid && (
                <Switch
                  checked={p.enabled}
                  disabled={busyName === p.name}
                  label={t('toolsHub.plugins.toggleNamed', { name: p.name })}
                  onClick={() => handleToggle(p)}
                />
              )}
            </span>
          )}
        />
      )
    }
  }
  // 装的过程里有话要说（要不要覆盖、装好了 / 没装上）时，安装那张卡不收
  const installShown = installOpen || isInstalling || !!pendingOverwrite || !!installMsg

  return (
    <div className="space-y-6">
      {/* 安装平时收在页头那个按钮里，点了才展开 */}
      {installShown && (
        <section className="op-card op-card-pad op-enter space-y-3" data-testid="hub-install">
          <p className="text-sw-sm text-ink-tertiary">{t('toolsHub.plugins.standardHint')}</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Button icon={<FolderOpen />} onClick={handlePickFolder} disabled={isInstalling}>
              {t('toolsHub.plugins.chooseFolder')}
            </Button>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <GitBranch className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
                <input
                  value={githubUrl}
                  onChange={e => setGithubUrl(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleGithubInstall() }}
                  placeholder={t('toolsHub.plugins.repositoryPlaceholder')}
                  className="op-input pl-8"
                />
              </div>
              <Button variant="primary" onClick={handleGithubInstall} loading={isInstalling} disabled={!githubUrl.trim()}>
                {t('toolsHub.plugins.install')}
              </Button>
            </div>
          </div>
          {pendingOverwrite && (
            <div className="flex flex-wrap items-center gap-2 text-sw-sm text-warning">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">{t('toolsHub.plugins.overwritePrompt', { names: pendingOverwrite.names.join(', ') })}</span>
              <Button size="sm" variant="danger" onClick={() => runInstall(pendingOverwrite.source, true)}>{t('toolsHub.plugins.overwrite')}</Button>
              <Button size="sm" variant="ghost" onClick={() => setPendingOverwrite(null)}>{t('common.actions.cancel')}</Button>
            </div>
          )}
          {installMsg && (
            <div className={`flex items-center gap-1.5 text-sw-sm ${installMsg.ok ? 'text-success' : 'text-danger'}`}>
              {installMsg.ok ? <CheckCircle className="h-3.5 w-3.5 shrink-0" /> : <XCircle className="h-3.5 w-3.5 shrink-0" />}
              <span className="min-w-0 break-words">
                {installMsg.ok
                  ? t('toolsHub.plugins.installedSummary', {
                      plugins: installMsg.installed.map(item => t('toolsHub.plugins.installedItem', {
                        name: `${item.name}${item.version ? ` ${item.version}` : ''}`,
                        skillCount: item.skillCount,
                        serverCount: item.mcpServerCount,
                      })).join(', '),
                      skipped: installMsg.skippedNames.length > 0
                        ? t('toolsHub.plugins.skipped', { names: installMsg.skippedNames.join(', ') })
                        : '',
                    })
                  : (installMsg.raw || (installMsg.key ? t(installMsg.key, installMsg.values) : ''))}
              </span>
            </div>
          )}
        </section>
      )}

      {/* 你添加的在上（插件包的开关、卸载就在行尾），随 App 自带的按类型摆在下面；点一行跳到它那一类 */}
      {isLoading ? (
        <LoadingLine />
      ) : (
        <HubItemsList query={query} bundles={installedPlugins.map(bundleCard)} />
      )}
    </div>
  )
}

// ---- 规则：对话里定下、代码强制执行的 hook ----

/**
 * 按来源分组：「所有 Agent」（local-rules 插件里的）→ 每个独立 Agent 一组（它自己目录里的，只对它生效）
 * → 「来自插件 X」（第三方插件自带的）。位置即范围，分组就是范围。
 */
function RulesTab() {
  const { t } = useTranslation()
  const entries = useHookStore(s => s.entries)
  const loaded = useHookStore(s => s.loaded)
  const unavailable = useHookStore(s => s.unavailable)
  const refresh = useHookStore(s => s.refresh)
  const setRuleEnabled = useHookStore(s => s.setEnabled)
  const removeRule = useHookStore(s => s.remove)
  useEffect(() => { void refresh() }, [refresh])

  // 开关失败的原因就地显示几秒（比如同名生效版已存在），不吞掉
  const [ruleErrors, setRuleErrors] = useState<Record<string, string>>({})
  const showRuleError = (rule: HookEntry, message: string): void => {
    setRuleErrors(prev => ({ ...prev, [rule.id]: message }))
    setTimeout(() => setRuleErrors(prev => {
      if (prev[rule.id] !== message) return prev
      const next = { ...prev }
      delete next[rule.id]
      return next
    }), 6000)
  }
  const toggleRule = async (rule: HookEntry): Promise<void> => {
    const result = await setRuleEnabled(rule.file, rule.status === 'off')
    if (!result.ok) showRuleError(rule, result.error || t('toolsHub.plugins.ruleToggleFailed'))
  }
  const deleteRule = async (rule: HookEntry): Promise<void> => {
    const result = await removeRule(rule.file)
    if (!result.ok) showRuleError(rule, result.error || t('toolsHub.rules.deleteFailed'))
  }

  const groups = useMemo(() => {
    const global: HookEntry[] = []
    const agents = new Map<string, { name: string; rules: HookEntry[] }>()
    const teams = new Map<string, { name: string; rules: HookEntry[] }>()
    const plugins = new Map<string, HookEntry[]>()
    for (const rule of entries) {
      if (rule.source.kind === 'agent') {
        const group = agents.get(rule.source.id) ?? { name: rule.source.name, rules: [] }
        group.rules.push(rule)
        agents.set(rule.source.id, group)
      } else if (rule.source.kind === 'team') {
        // 频道规则的 source.name 是「团队 › 频道」，分组标题只取团队名（第一段）
        const group = teams.get(rule.source.id) ?? { name: rule.source.name.split(' › ')[0], rules: [] }
        group.rules.push(rule)
        teams.set(rule.source.id, group)
      } else if (rule.source.id === LOCAL_RULES_PLUGIN) {
        global.push(rule)
      } else {
        const group = plugins.get(rule.source.id) ?? []
        group.push(rule)
        plugins.set(rule.source.id, group)
      }
    }
    const sections: { key: string; title: string; rules: HookEntry[] }[] = []
    if (global.length) sections.push({ key: 'global', title: t('toolsHub.rules.allAgents'), rules: global })
    for (const [id, group] of Array.from(agents.entries())) sections.push({ key: `agent:${id}`, title: group.name, rules: group.rules })
    for (const [id, group] of Array.from(teams.entries())) sections.push({ key: `team:${id}`, title: t('toolsHub.rules.teamRules', { name: group.name }), rules: group.rules })
    for (const [name, rules] of Array.from(plugins.entries())) sections.push({ key: `plugin:${name}`, title: t('toolsHub.rules.fromPlugin', { name }), rules })
    return sections
  }, [entries, t])

  return (
    <div className="space-y-6">
      <p className="text-sw-sm text-ink-secondary">{t('toolsHub.rules.intro')}</p>
      {unavailable ? (
        <div data-testid="rules-unavailable">
          <EmptyState icon={<ShieldCheck />} title={t('toolsHub.rules.desktopOnly')} />
        </div>
      ) : !loaded ? (
        <LoadingLine />
      ) : groups.length === 0 ? (
        <EmptyState icon={<ShieldCheck />} title={t('toolsHub.rules.empty')} hint={t('toolsHub.rules.emptyHint')} />
      ) : groups.map(section => (
        <section key={section.key}>
          <h3 className="op-section-label mb-2">{section.title}</h3>
          <ul className={LIST_CARD} data-testid="plugin-rules" data-rules-group={section.key}>
            {section.rules.map(rule => (
              <RuleRow key={rule.id} rule={rule} error={ruleErrors[rule.id]} onToggle={() => { void toggleRule(rule) }} onDelete={() => { void deleteRule(rule) }} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

function RuleRow({ rule, error, onToggle, onDelete }: { rule: HookEntry; error?: string; onToggle: () => void; onDelete: () => void }) {
  const { t } = useTranslation()
  const [confirming, setConfirming] = useState(false)
  // 只有自己定的能删（所有 Pal / 某个 Pal / 团队）；第三方插件自带的去插件页卸载
  const deletable = rule.source.kind !== 'plugin' || rule.source.id === LOCAL_RULES_PLUGIN
  const statusLabel = rule.status === 'ok' ? t('toolsHub.plugins.ruleStatusOk')
    : rule.status === 'error' ? t('toolsHub.plugins.ruleStatusError')
      : t('toolsHub.plugins.ruleStatusOff')
  return (
    <li className={`flex min-h-row min-w-0 items-center gap-2 px-4 py-1 ${LIST_ROW}`}>
      <ItemIcon glyph="shield" seed={`rule:${rule.id}`} name={rule.description || rule.id} size={20} status={rule.status === 'ok' ? 'ok' : rule.status === 'error' ? 'error' : 'off'} />
      <span className={`min-w-0 truncate text-sw-base ${rule.status === 'off' ? 'text-ink-tertiary' : 'text-ink-primary'}`} title={rule.file}>
        {rule.description || rule.id}
      </span>
      <span className="shrink-0 text-sw-xs text-ink-tertiary">{statusLabel}</span>
      {rule.status === 'error' && rule.error && (
        <span className="min-w-0 truncate text-sw-xs text-danger" title={rule.error}>{rule.error}</span>
      )}
      {error && (
        <span className="min-w-0 truncate text-sw-xs text-danger" data-testid="plugin-rule-error" title={error}>{error}</span>
      )}
      {confirming ? (
        <span className="ml-auto flex shrink-0 items-center gap-1.5" data-testid="rule-delete-confirm">
          <span className="text-sw-sm text-ink-secondary">{t('toolsHub.rules.deleteConfirm')}</span>
          <Button size="sm" variant="danger" onClick={() => { setConfirming(false); onDelete() }} data-testid="rule-delete-yes">{t('toolsHub.rules.deleteYes')}</Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>{t('toolsHub.rules.deleteNo')}</Button>
        </span>
      ) : (
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {deletable && (
            <IconButton
              size="sm"
              icon={<Trash2 />}
              label={t('toolsHub.rules.deleteNamed', { name: rule.description || rule.id })}
              onClick={() => setConfirming(true)}
              data-testid="rule-delete"
            />
          )}
          {rule.offReason !== 'plugin' && (
            <Switch
              checked={rule.status !== 'off'}
              label={t('toolsHub.plugins.ruleToggleNamed', { name: rule.description || rule.id })}
              onClick={onToggle}
            />
          )}
        </span>
      )}
    </li>
  )
}
