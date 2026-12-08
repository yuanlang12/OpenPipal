/**
 * 「+」菜单里这个 Pal 多出来的几类资料（文件夹、Figma 链接、品牌资产…）——起始页和对话页共用一份。
 *
 * 清单来自 ~/.openpipal/system-agents/<role>/preflow.json 的 contextButtons；没有清单的 Pal 没有这几项，
 * 「+」照旧直接开文件选择器。两处各写一份的话，起始页能加的东西对话里加不了（所有者 2026-11-29 指出的不一致）。
 *
 * 资料和随消息的附件不是一回事：附件跟着那一条消息走；资料记在这条对话上（conversationConfig.initialAssets），
 * 之后每一轮都在，压缩历史也不丢。
 */
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileCode, FolderGit2, Image as ImageIcon, Link2, Paperclip } from 'lucide-react'
import type { InitialAsset } from '../../types'
import {
  resolvePreflowManifest,
  type PreflowContextButton,
  type PreflowContextKind,
  type PreflowManifest,
} from '../../i18n/preflowManifest'

const KIND_META: Record<PreflowContextKind, { icon: typeof Link2; category: InitialAsset['category'] }> = {
  brand: { icon: FolderGit2, category: 'brand' },
  screenshot: { icon: ImageIcon, category: 'refs' },
  codebase: { icon: FileCode, category: 'kits' },
  figma: { icon: Link2, category: 'refs' },
}

function usePreflowLocale(): 'en' | 'zh-CN' {
  const { i18n } = useTranslation()
  return i18n.resolvedLanguage === 'en' || i18n.language.startsWith('en') ? 'en' : 'zh-CN'
}

/** 对话页用：按 Pal 名取它的几类资料（已按界面语言换好文案）。起始页手里本来就有清单，直接用 displayManifest */
export function useRoleMaterialKinds(roleName: string): PreflowContextButton[] {
  const locale = usePreflowLocale()
  const [manifest, setManifest] = useState<PreflowManifest | null>(null)
  useEffect(() => {
    setManifest(null)
    const fn = (window.api as any)?.getRolePreflow
    if (!roleName || typeof fn !== 'function') return
    let cancelled = false
    Promise.resolve(fn(roleName))
      .then((m: PreflowManifest | null) => { if (!cancelled) setManifest(m || null) })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [roleName])
  return useMemo(
    () => (manifest ? resolvePreflowManifest(manifest, locale).contextButtons || [] : []),
    [manifest, locale]
  )
}

export interface RoleMaterialPicker {
  uploading: boolean
  pick: (kind: string) => Promise<void>
  figma: { open: boolean; url: string; setUrl: (url: string) => void; submit: () => void; cancel: () => void }
}

/** 选一类资料：截图 / 文件走系统选择器并拷进上传目录，文件夹只登记路径，Figma 收一条链接 */
export function useRoleMaterialPicker(onAsset: (asset: InitialAsset) => void): RoleMaterialPicker {
  const [uploading, setUploading] = useState(false)
  const [figmaOpen, setFigmaOpen] = useState(false)
  const [figmaUrl, setFigmaUrl] = useState('')

  const pick = async (kind: string): Promise<void> => {
    const meta = KIND_META[kind as PreflowContextKind]
    if (!meta) return
    if (kind === 'figma') { setFigmaOpen(true); return }
    try {
      setUploading(true)
      // 文件夹只登记路径引用（渐进式披露：Pal 用 ls/read 按需读，不拷贝不解压）
      const accept = kind === 'screenshot' ? 'image' : kind === 'codebase' ? 'folder' : 'any'
      const paths = await window.api.openFileDialog?.(accept)
      for (const p of paths || []) {
        if (kind === 'codebase') {
          onAsset({ category: meta.category, fileName: p.replace(/\/+$/, '').split('/').pop() || p, path: p, sourceType: 'codebase' })
          continue
        }
        const asset = await window.api.uploadAssetToCategory?.(p, meta.category)
        if (asset) onAsset(asset as InitialAsset)
      }
    } catch (err) {
      console.error('上传失败:', err)
    } finally {
      setUploading(false)
    }
  }

  const closeFigma = (): void => { setFigmaUrl(''); setFigmaOpen(false) }
  const submitFigma = (): void => {
    const url = figmaUrl.trim()
    if (!url) { closeFigma(); return }
    const name = url.match(/figma\.com\/(?:file|design|proto)\/[^/]+\/([^?/]+)/i)?.[1]
    let fileName = 'figma-link'
    try { if (name) fileName = decodeURIComponent(name).slice(0, 60) } catch { /* 解不开就用默认名 */ }
    onAsset({ category: 'refs', fileName: `${fileName} (Figma)`, path: url, sourceType: 'figma' })
    closeFigma()
  }

  return { uploading, pick, figma: { open: figmaOpen, url: figmaUrl, setUrl: setFigmaUrl, submit: submitFigma, cancel: closeFigma } }
}

/** 「+」菜单的内容：第一项永远是「文件或图片」（和没有清单的 Pal 点「+」是同一件事），后面是这个 Pal 的几类资料 */
export function MaterialMenuItems({ kinds, onPickFiles, onPickKind, itemClassName }: {
  kinds: PreflowContextButton[]
  onPickFiles: () => void
  onPickKind: (kind: string) => void
  itemClassName: string
}) {
  const { t } = useTranslation()
  const row = (key: string, Icon: typeof Link2, label: string, subtitle: string, onClick: () => void) => (
    <button key={key} data-testid={`material-item-${key}`} onClick={onClick} className={`${itemClassName} py-2`}>
      <Icon className="w-4 h-4 text-brand-500 shrink-0" strokeWidth={1.75} />
      <span className="min-w-0">
        <span className="block text-sw-sm font-medium">{label}</span>
        <span className="block text-sw-xs text-ink-tertiary truncate">{subtitle}</span>
      </span>
    </button>
  )
  return (
    <>
      {row('files', Paperclip, t('chat.preflow.context.files.label'), t('chat.preflow.context.files.subtitle'), onPickFiles)}
      {kinds.map(entry => {
        const kind = typeof entry === 'string' ? entry : entry.kind
        const meta = KIND_META[kind]
        if (!meta) return null
        // 字符串 = 内置文案；对象 = 同一上传通道、Pal 自定义文案（teacher 不说「品牌资产」）
        const label = (typeof entry === 'object' && entry.label) || t(`chat.preflow.context.${kind}.label`)
        const subtitle = (typeof entry === 'object' && entry.subtitle) || t(`chat.preflow.context.${kind}.subtitle`)
        return row(kind, meta.icon, label, subtitle, () => onPickKind(kind))
      })}
      <div className="px-3 pt-1.5 pb-1 text-sw-xs text-surface-400 border-t border-surface-100 mt-1 whitespace-nowrap">
        {t('chat.preflow.materialsScopeHint')}
      </div>
    </>
  )
}

/** 已加的资料：一枚一个，带删除 */
export function MaterialChip({ asset, onRemove }: { asset: InitialAsset; onRemove: () => void }) {
  const Icon = asset.sourceType === 'figma' ? Link2 : asset.sourceType === 'codebase' ? FolderGit2 : Paperclip
  return (
    <span data-testid="material-chip" className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-100 text-sw-xs text-surface-500">
      <Icon className="w-3 h-3" />
      <span className="max-w-[160px] truncate">{asset.fileName}</span>
      <button onClick={onRemove} className="ml-0.5 text-surface-300 hover:text-surface-500">×</button>
    </span>
  )
}

/** Figma 链接的内嵌输入：回车添加，Esc 取消 */
export function FigmaLinkInput({ figma, className = '' }: { figma: RoleMaterialPicker['figma']; className?: string }) {
  const { t } = useTranslation()
  if (!figma.open) return null
  return (
    <div data-testid="figma-link-input" className={`rounded-lg border border-brand-300 bg-white/60 dark:bg-surface-50 p-3 ${className}`}>
      <div className="text-sw-sm font-medium text-ink-secondary dark:text-surface-300 mb-2">{t('chat.preflow.figma.pasteLink')}</div>
      <div className="flex gap-2 flex-wrap">
        <input
          type="url"
          autoFocus
          value={figma.url}
          onChange={e => figma.setUrl(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); figma.submit() }
            if (e.key === 'Escape') figma.cancel()
          }}
          placeholder="https://www.figma.com/file/..."
          className="flex-1 min-w-[min(14rem,100%)] px-3 py-2 text-sw-base rounded-md border border-border dark:border-surface-100 bg-white dark:bg-surface-50 text-ink-primary placeholder:text-surface-300 focus:outline-none focus:ring-2 focus:ring-brand-500/30"
        />
        <button onClick={figma.submit} className="px-3 py-2 text-sw-base rounded-md bg-brand-500 hover:bg-brand-600 text-ink-on-accent">{t('chat.preflow.actions.add')}</button>
        <button onClick={figma.cancel} className="px-2 py-2 text-sw-base rounded-md text-ink-tertiary hover:bg-surface-100 dark:hover:bg-surface-50">{t('chat.preflow.actions.cancel')}</button>
      </div>
    </div>
  )
}
