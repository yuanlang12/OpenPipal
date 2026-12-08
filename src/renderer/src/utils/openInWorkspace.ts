import { useWorkspaceStore } from '../stores/workspaceStore'
import { useArtifactStore } from '../stores/artifactStore'
import { stripDcSuffix } from './format'

/** 把 AI 做出来的一件预览（网页 / 文档 / 图…）在工作区里打开。预览已经不在了（没加载回来）就什么都不做。 */
export function openArtifactPreview(artifactId: string, fallbackTitle: string): void {
  const artifact = useArtifactStore.getState().artifacts.find(candidate => candidate.id === artifactId)
  if (!artifact) return
  useArtifactStore.getState().setActive(artifact.id)
  useWorkspaceStore.getState().openTab({ kind: 'artifact', title: stripDcSuffix(artifact.title) || fallbackTitle, artifactId: artifact.id })
}

/** 内置浏览器能直接放的音视频：走预览页（webview 直接加载这份文件），不交给系统播放器 */
const PLAYABLE_MEDIA = /\.(mp4|m4v|webm|mp3|m4a|wav|ogg)$/i

/** 本机文件的 file:// 地址（路径里的中文、空格、# ? 都要转义，不然网页里的相对路径会找错地方） */
export function fileUrl(filePath: string): string {
  return `file://${filePath.split('/').map(encodeURIComponent).join('/')}`
}

/** 一份本机文件在工作区里开成哪种标签页：音视频进预览页（文件页放不了），其余进文件页（按扩展名分发） */
function localFileTab(filePath: string, title?: string, url = fileUrl(filePath)): { kind: 'preview'; title: string; url: string } | { kind: 'file'; title: string; filePath: string } {
  const name = title || filePath.split('/').pop() || filePath
  return PLAYABLE_MEDIA.test(filePath) && filePath.startsWith('/')
    ? { kind: 'preview', title: name, url }
    : { kind: 'file', title: name, filePath }
}

/**
 * 统一入口：把链接/文件路径"在 workspace 中预览"。
 *
 * 根据 target 自动判断 tab 类型：
 *   - http(s):// → preview tab（iframe）
 *   - file:// 或绝对路径 → 音视频进 preview tab，其余进 file tab（按扩展名分发）
 *   - 相对路径或奇怪的字符串 → 交给系统默认应用打开
 */
export function openInWorkspace(target: string, options?: { title?: string; fallbackExternal?: boolean }): boolean {
  if (!target) return false
  const { openTab } = useWorkspaceStore.getState()
  const { title, fallbackExternal = true } = options || {}

  // HTTP(S) URL
  if (/^https?:\/\//i.test(target)) {
    openTab({ kind: 'preview', title: title || target, url: target })
    return true
  }

  // file:// URL
  if (/^file:\/\//i.test(target)) {
    // 已经是地址了：音视频原样交给预览页，不再转义一遍
    openTab(localFileTab(target.replace(/^file:\/\//i, ''), title, target))
    return true
  }

  // 绝对路径（Unix）
  if (target.startsWith('/') && !target.includes('://')) {
    openTab(localFileTab(target, title))
    return true
  }

  // ~/... 展开由主进程 realpath 处理
  if (target.startsWith('~/')) {
    openTab({ kind: 'file', title: title || target.split('/').pop() || target, filePath: target })
    return true
  }

  // Unknown/active schemes are neither workspace files nor safe OS paths.
  // Do not pass javascript:, data:, custom protocols, or similar values to
  // Electron. Relative paths intentionally continue to the existing fallback.
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return false

  // 未能识别，降级到系统默认应用
  if (fallbackExternal) {
    ;(window as any).api?.openFile?.(target)
  }
  return false
}

/** 右边工作区的文件页能直接看的类型；演示、表格、压缩包这些看不了的交给系统默认程序 */
const WORKSPACE_PREVIEWABLE = /\.(md|markdown|txt|pdf|png|jpe?g|gif|webp|svg|csv|json)$/i
const WEB_PAGE = /\.html?$/i

/**
 * 打开一份成果文件（成果卡 / 「作品」页 / 团队资料库共用）：优先在右边工作区里就地看。
 * 网页成果走预览页（webview 直接加载这份文件，它旁边的脚本、图片按相对路径照常加载；预览页上有"在浏览器打开"）——
 * 以前网页一律交给系统浏览器，因为文件页只会把 HTML 当源码显示（所有者 2026-11-14：应该优先在内置的右侧打开）。
 * 视频、音频同样走预览页，在右边直接放（所有者 2026-11-21：导出的 mp4 点「打开」跳去了系统播放器）。
 * 文件页看得了的（文档、图片、PDF…）走文件页；其余（演示、表格、压缩包）交给系统默认程序。
 */
export function openOutputFile(filePath: string, title?: string): void {
  if (WEB_PAGE.test(filePath) && filePath.startsWith('/')) {
    useWorkspaceStore.getState().openTab({ kind: 'preview', title: title || filePath.split('/').pop() || filePath, url: fileUrl(filePath) })
  } else if (WORKSPACE_PREVIEWABLE.test(filePath) || PLAYABLE_MEDIA.test(filePath)) openInWorkspace(filePath, { title })
  else void (window as any).api?.openFile?.(filePath)
}

/**
 * 便捷包装：在 MessageBubble 等处把 URL/文件路径渲染成"可点击"行为。
 */
export function handleLinkClick(e: React.MouseEvent<HTMLAnchorElement>, href: string) {
  // Markdown content is model-controlled. Always cancel browser-default
  // navigation before routing the target through explicit product policy.
  e.preventDefault()
  const isExternal = /^https?:\/\//i.test(href)
  // 修饰键：用户显式要"在系统浏览器打开"
  if (e.metaKey || e.ctrlKey) {
    if (isExternal) {
      ;(window as any).api?.openFile?.(href)
      return
    }
  }
  // 默认：在 workspace 打开
  openInWorkspace(href)
}
