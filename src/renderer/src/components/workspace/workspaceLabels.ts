import type { TFunction } from 'i18next'
import type { WorkspaceTab } from '../../stores/workspaceStore'

export function workspaceTabTitle(tab: Pick<WorkspaceTab, 'title' | 'titleKey' | 'titleParams'>, t: TFunction): string {
  if (tab.title) return tab.title
  if (tab.titleKey) return t(tab.titleKey, tab.titleParams)
  return t('shell.workspace.untitledTab')
}

export function artifactTabTitleDescriptor(artifact: {
  type: string
  title: string
  titleKey?: string
}): { title: string; titleKey?: string } {
  const productTitleKey = artifact.type === 'todos'
    ? 'runtimeChrome.artifacts.todosTitle'
    : artifact.type === 'goal'
      ? 'runtimeChrome.artifacts.goalTitle'
      : artifact.titleKey
  if (productTitleKey) return { title: '', titleKey: productTitleKey }
  return artifact.title
    ? { title: artifact.title }
    : { title: '', titleKey: 'shell.workspace.fallback.untitledArtifact' }
}
