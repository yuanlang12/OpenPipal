import { useWorkspaceStore, SOURCES_TAB_ID } from '../../stores/workspaceStore'
import { ArtifactTab } from './tabs/ArtifactTab'
import { FileTab } from './tabs/FileTab'
import { PreviewTab } from './tabs/PreviewTab'
import { OutputsTab } from './tabs/OutputsTab'
import { FilesTab } from './tabs/FilesTab'
import { SourcesTab } from './tabs/SourcesTab'
import { SourcesPanel } from './SourcesPanel'
import { LaunchMenu } from './LaunchMenu'
import { useTranslation } from 'react-i18next'
import { workspaceTabTitle } from './workspaceLabels'

/**
 * Tab 内容宿主 —— 按 tab.kind 分发到对应渲染器。
 * 所有 tab 同时挂载（visibility 隐藏非激活的），保留 iframe/滚动/状态，切 tab 不丢。
 * 一页都没开（activeTabId 为 ''）时，中间摆「+」那张菜单。
 * 学习模式另有一页常驻的资料区（SOURCES_TAB_ID → SourcesPanel），只在 learner+study 下从 header 进。
 */
export function WorkspaceTabHost() {
  const { t } = useTranslation()
  const tabs = useWorkspaceStore(s => s.tabs)
  const activeTabId = useWorkspaceStore(s => s.activeTabId)
  const nothingOpen = !tabs.some(tab => tab.id === activeTabId) && activeTabId !== SOURCES_TAB_ID

  return (
    <div className="flex-1 min-h-0 relative flex flex-col">
      {nothingOpen && (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <LaunchMenu variant="inline" />
        </div>
      )}

      {/* Sources pinned tab —— Cave 模式专属,常驻挂载（即使 header 不显示入口） */}
      <div
        className={[
          'absolute inset-0 flex flex-col',
          activeTabId === SOURCES_TAB_ID ? '' : 'invisible pointer-events-none'
        ].join(' ')}
        aria-hidden={activeTabId !== SOURCES_TAB_ID}
      >
        <SourcesPanel />
      </div>

      {tabs.map(tab => {
        const visible = tab.id === activeTabId
        return (
          <div
            key={tab.id}
            className={[
              'absolute inset-0 flex flex-col',
              visible ? '' : 'invisible pointer-events-none'
            ].join(' ')}
            aria-hidden={!visible}
          >
            {tab.kind === 'artifact' && tab.artifactId && (
              <ArtifactTab artifactId={tab.artifactId} />
            )}
            {tab.kind === 'file' && tab.filePath && (
              <FileTab filePath={tab.filePath} />
            )}
            {tab.kind === 'preview' && (
              <PreviewTab
                url={tab.url}
                srcdoc={tab.srcdoc}
                title={tab.url || tab.srcdoc ? workspaceTabTitle(tab, t) : undefined}
              />
            )}
            {tab.kind === 'outputs' && <OutputsTab />}
            {tab.kind === 'files' && <FilesTab />}
            {tab.kind === 'sources' && <SourcesTab />}
          </div>
        )
      })}
    </div>
  )
}
