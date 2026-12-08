/**
 * 问卷页 —— AI 用 questions_v2 发来一组题时，右侧面板里的那一整页（窄窗里点开后占满整栏）。
 *
 * 两种提问各在各的地方（所有者 2026-11-21）：
 *   - ask_user：对话里一句简单的对齐（选一个 / 填几项）→ 输入框上方那张「需要你」卡；
 *   - questions_v2：一次要对齐好几件事（配色、风格、受众…，设计助手最常用）→ 这一页。
 *     要比着看、来回改，得有整页的地方；挤在输入框上方一次一道，看不到全貌。
 *
 * 题目和选项写什么全由 AI 定，这里只管怎么摆：
 *   - text-options：一行一个选项，左边的记号说明怎么答（圆 = 选一个，方 = 可多选）；选项都短就排成两三列。自动附「其他」
 *   - svg-options：带预览图的小卡（色板 / 形状 / 字体）
 *   - multi-chip：紧凑多选
 *   - slider：数值滑块；freeform：自由填写
 *
 * 规则：**没答的题就是交给 AI 判断**（提交时统一填 aiDecisionAnswer），不逐题摆「交给 AI」按钮。
 * allowAiDecision:false 的题是例外：必须本人裁决，标「必答」，没答就拦住提交并滚到那道题。
 * 答到一半的内容记在 chat/questionsDraft.ts：这一页会被卸掉重挂（生成中 → 定稿、面板关了又开），先前点的不能丢。
 */

import { useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type DragEvent as ReactDragEvent } from 'react'
import { Check, FileText, Paperclip, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { extractPastedImages } from '../../../utils/pasteImages'
import { shouldOfferAiDecision } from '../../../chat/questionChoices'
import { questionsDraftFor, saveQuestionsDraft } from '../../../chat/questionsDraft'
import { useChatStore } from '../../../stores/chatStore'
import { useAppStore } from '../../../stores/appStore'
import type { FileAttachmentData } from '../../../types'
import { questionsPreviewImageUrl } from '../../../../../shared/safe-svg'
import { Button } from '../../ui'

interface QuestionBase {
  id: string
  title: string
  subtitle?: string
  /** false = 必须由用户本人裁决，不能交给 AI */
  allowAiDecision?: boolean
  /** 这道题下方放文件上传位（模型声明"这道题的最准答案是一份原件"）；attachHint 是引导语 */
  attach?: boolean
  attachHint?: string
}
interface TextOptionsQuestion extends QuestionBase { kind: 'text-options'; options: string[]; multi?: boolean; default?: string }
interface SvgOption { value: string; label?: string; svg?: string }
interface SvgOptionsQuestion extends QuestionBase { kind: 'svg-options'; options: SvgOption[]; default?: string }
interface SliderQuestion extends QuestionBase { kind: 'slider'; min: number; max: number; step?: number; default?: number }
interface FreeformQuestion extends QuestionBase { kind: 'freeform'; placeholder?: string }
interface MultiChipQuestion extends QuestionBase { kind: 'multi-chip'; options: string[] }
type Question = TextOptionsQuestion | SvgOptionsQuestion | SliderQuestion | FreeformQuestion | MultiChipQuestion

const OTHER = '__other__'
/** 选项都不超过这么宽（汉字算 2、字母数字算 1，即 6 个汉字）就排成多列；有一个超了就一行一个，长句子不折成三四行 */
const COMPACT_OPTION_WIDTH = 12

/** 图片扩展名判定 —— 与 InputBar.isImageFile 同一组扩展 */
const isImageFile = (name: string): boolean => /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name)

/** 选项元素收敛成字符串：规范化理应已经做过，这里再强转一次，防坏数据把对象直接交给 React 渲染 */
const optionText = (option: unknown): string =>
  typeof option === 'string' ? option : String((option as any)?.label ?? (option as any)?.value ?? '')

const displayWidth = (text: string): number =>
  Array.from(text).reduce((width, char) => width + ((char.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1), 0)

/**
 * 标签页里的问卷：定稿的那一份要对上「还在等」的那一份（pendingQuestionsV2）才摆题；
 * 对不上 = 已经交过卷了（标签页还没来得及关 / 旧记录），只说一句。
 */
export function QuestionsTab({ artifactId, content, fallbackTitle, streaming }: {
  artifactId: string
  content: string
  fallbackTitle?: string
  streaming: boolean
}) {
  const { t } = useTranslation()
  const pending = useChatStore(s => s.pendingQuestionsV2)
  const conversationId = useChatStore(s => s.activeConversationId) || ''
  const submitQuestionsV2 = useChatStore(s => s.submitQuestionsV2)
  const roleName = useAppStore(s => s.currentRole?.name) || 'general'

  const payload = useMemo(() => {
    try {
      const parsed = JSON.parse(content || '{}')
      return {
        title: typeof parsed?.title === 'string' && parsed.title ? parsed.title : fallbackTitle || '',
        questions: Array.isArray(parsed?.questions) ? parsed.questions as any[] : []
      }
    } catch {
      return { title: fallbackTitle || '', questions: [] as any[] } // 半截 JSON：先当成一道题都还没到
    }
  }, [content, fallbackTitle])

  if (!streaming && pending?.artifactId !== artifactId) {
    return <div className="flex flex-1 items-center justify-center text-sw-sm text-ink-tertiary">{t('chat.questions.submitted')}</div>
  }

  return (
    <QuestionsPage
      conversationId={conversationId}
      artifactId={streaming ? null : artifactId}
      title={payload.title}
      questions={payload.questions}
      streaming={streaming}
      onSubmit={(answers, images, files) => { void submitQuestionsV2(answers, roleName, images, files) }}
    />
  )
}

interface PageProps {
  conversationId: string
  /** null = 题目还在一道道生成（还没有编号） */
  artifactId: string | null
  title: string
  questions: any[]  // 来自 agent，运行时类型检查
  streaming: boolean
  onSubmit: (answers: Record<string, any>, images?: string[], files?: FileAttachmentData[]) => void
}

function QuestionsPage({ conversationId, artifactId, title, questions, streaming, onSubmit }: PageProps) {
  const { t } = useTranslation()
  // 草稿只在挂载时取一次：之后这一页自己是唯一的写入方（见 questionsDraft.ts）
  const [draft] = useState(() => questionsDraftFor(conversationId, artifactId))
  // 你动过的答案（按题 id）。没动过的题读它自带的默认值（valueOf）——不在挂载时把默认值抄进来：
  // 题目可能还在一道道生成，后到的题那时还不存在
  const [values, setValues] = useState<Record<string, any>>(draft.values)
  const valueOf = (q: any): any => (values[q.id] !== undefined ? values[q.id] : q?.default)
  // 「其他」里自己填的字（按题 id）
  const [otherText, setOtherText] = useState<Record<string, string>>(draft.otherText)
  // 预览图加载失败的选项（key = `${questionId}::${optionValue}`）→ 改渲染中性占位卡
  const [brokenPreviews, setBrokenPreviews] = useState<Record<string, boolean>>({})

  // 附件仅按 Agent 明确声明的题内上传位分桶。没有 attach:true 就不出现上传入口，
  // 也不接管用户的粘贴行为；用户要主动补充无关材料时仍可用聊天输入框正常发送。
  const [zoneImages, setZoneImages] = useState<Record<string, string[]>>(draft.images)
  const [zoneFiles, setZoneFiles] = useState<Record<string, FileAttachmentData[]>>(draft.files)
  const [uploading, setUploading] = useState(false)
  const [attachNoticeKey, setAttachNoticeKey] = useState('')
  const [dragZone, setDragZone] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const fileInputZone = useRef<string | null>(null)
  // 提交被必答题拦下后才亮：进来就一片警示色是在指责还没开始答的人
  const [showMissing, setShowMissing] = useState(false)
  const questionRefs = useRef<Record<string, HTMLElement | null>>({})

  useEffect(() => {
    saveQuestionsDraft(conversationId, { values, otherText, images: zoneImages, files: zoneFiles })
  }, [conversationId, values, otherText, zoneImages, zoneFiles])

  const attachQuestions = questions.filter((q: any) => q?.attach === true && typeof q?.id === 'string' && q.id)
  const hasAiDelegation = questions.some((q: any) =>
    (q?.kind === 'text-options' || q?.kind === 'svg-options') && shouldOfferAiDecision(q)
  )
  // ⌘V 只有唯一且明确的 Agent 请求目标时才接管。多个上传位时不猜归属，用户应在具体题下
  // 点击"传文件"，避免把同一份材料误绑到错误答案。
  const pasteZoneRef = useRef<string | null>(null)
  pasteZoneRef.current = attachQuestions.length === 1 ? attachQuestions[0].id : null

  const pushZoneImage = (zone: string, b64: string): void =>
    setZoneImages(prev => ({ ...prev, [zone]: [...(prev[zone] || []), b64] }))

  // 非图片文件 → 走现成的 file:upload IPC 落到 workspace/uploads/，返回路径供 AI 工具读取
  // （与 InputBar.addFileAttachment 同一条管道，不新增后端）
  const uploadAsFileAttachment = async (filePath: string, zone: string): Promise<void> => {
    if (!(window.api as any)?.uploadFile) return
    try {
      setUploading(true)
      const uploaded = await (window.api as any).uploadFile(filePath)
      setZoneFiles(prev => ({ ...prev, [zone]: [...(prev[zone] || []), {
        fileName: uploaded.fileName,
        fileType: (uploaded.fileName.split('.').pop() || ''),
        sizeBytes: uploaded.sizeBytes,
        path: uploaded.path
      }] }))
    } catch (err) {
      console.error('[QuestionsTab] 文件上传失败:', err)
    } finally {
      setUploading(false)
    }
  }

  const handleFiles = (fileList: FileList | File[], zone: string): void => {
    for (const file of Array.from(fileList)) {
      if (file.type.startsWith('image/') || isImageFile(file.name)) {
        const reader = new FileReader()
        reader.onload = () => {
          const base64 = (reader.result as string).split(',')[1]
          pushZoneImage(zone, base64)
        }
        reader.readAsDataURL(file)
        continue
      }
      // Electron 32+ 移除了 File.path——真实路径走 preload 的 webUtils；旧字段兜底 legacy。
      const filePath = ((window.api as any)?.getPathForFile?.(file) ?? (file as any).path) as string | undefined
      if (!filePath) {
        // 浏览器插件模式无 path，桌面优先——不为插件新造上传通道，轻提示即可
        setAttachNoticeKey('chat.questions.browserFileUnsupported')
        continue
      }
      void uploadAsFileAttachment(filePath, zone)
    }
  }

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>): void => {
    if (e.target.files && fileInputZone.current) handleFiles(e.target.files, fileInputZone.current)
    e.target.value = ''
  }

  const handleAttachDragOver = (zone: string) => (e: ReactDragEvent<HTMLDivElement>): void => {
    e.preventDefault(); e.stopPropagation()
    if (dragZone !== zone) setDragZone(zone)
  }
  const handleAttachDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
    e.preventDefault(); e.stopPropagation()
    setDragZone(null)
  }
  const handleAttachDrop = (zone: string) => (e: ReactDragEvent<HTMLDivElement>): void => {
    e.preventDefault(); e.stopPropagation()
    setDragZone(null)
    const files = e.dataTransfer?.files
    if (files && files.length > 0) handleFiles(files, zone)
  }

  // ⌘V 粘贴图片/文件——只在 Agent 请求了唯一附件位时接管；跳过正落焦在输入框
  // （聊天输入框、「其他」自由输入）里的粘贴，不抢那里的文本粘贴行为。
  useEffect(() => {
    const handler = (e: ClipboardEvent): void => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      const zone = pasteZoneRef.current
      if (!zone) return
      extractPastedImages(e, (b64) => pushZoneImage(zone, b64), {
        onFilePath: (p) => { void uploadAsFileAttachment(p, zone) }
      })
    }
    window.addEventListener('paste', handler)
    return () => window.removeEventListener('paste', handler)
  }, [])

  const removePendingImage = (zone: string, i: number): void =>
    setZoneImages(prev => ({ ...prev, [zone]: (prev[zone] || []).filter((_, idx) => idx !== i) }))
  const removePendingFile = (zone: string, i: number): void =>
    setZoneFiles(prev => ({ ...prev, [zone]: (prev[zone] || []).filter((_, idx) => idx !== i) }))

  const set = (id: string, v: any): void => setValues(prev => ({ ...prev, [id]: v }))
  /** 单选：再点一次选中的那个 = 取消（回到「交给 AI」）。null 表示你明确清掉了，连题目自带的默认值也不要 */
  const pickSingle = (q: any, value: string): void => set(q.id, valueOf(q) === value ? null : value)
  const toggleMulti = (q: any, value: string): void => {
    const cur: string[] = Array.isArray(valueOf(q)) ? valueOf(q) : []
    set(q.id, cur.includes(value) ? cur.filter(x => x !== value) : [...cur, value])
  }

  const hasAttachment = (q: any): boolean => !!(zoneImages[q.id]?.length || zoneFiles[q.id]?.length)
  /** 作答判定：空数组 / 空串 / 未定义都算没答；选了「其他」但没填字也算没答 */
  const isAnswered = (q: any): boolean => {
    const raw = valueOf(q)
    if (Array.isArray(raw)) return raw.some(x => x !== OTHER || !!otherText[q.id]?.trim())
    if (raw === OTHER) return !!otherText[q.id]?.trim()
    return raw !== undefined && raw !== null && raw !== ''
  }
  // 必答 = Agent 声明「本人裁决」（allowAiDecision:false，如写入/删除个人档案）。
  // 其余题不答就是交给 AI —— 但这条豁免绝不能覆盖必答题，否则等于把确认权悄悄让渡出去。
  const isRequired = (q: any): boolean => !shouldOfferAiDecision(q)
  const missingRequired = questions.filter((q: any) => q?.id && isRequired(q) && !isAnswered(q))
  const answeredCount = questions.filter((q: any) => q?.id && (isAnswered(q) || hasAttachment(q))).length

  const handleSubmit = (): void => {
    if (streaming) return
    if (missingRequired.length > 0) {
      setShowMissing(true)
      questionRefs.current[missingRequired[0].id]?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      return
    }
    // 把「其他」的文字并进最终答案；没答的题统一落成「交给 AI 判断」，
    // 于是模型收到的答案表永远是全的（缺 key 与"用户跳过"分不清，会逼它反问）
    const final: Record<string, any> = {}
    const delegated = new Set<string>() // 落成「交给 AI」的题：下面挂材料时不该再跟一句"你判断"
    for (const q of questions) {
      const raw = valueOf(q)
      const otherVal = otherText[q.id]?.trim()
      if (raw === OTHER && otherVal) {
        final[q.id] = otherVal
      } else if (Array.isArray(raw)) {
        const mapped = raw.map((x: string) => x === OTHER ? otherVal : x).filter(Boolean)
        if (mapped.length > 0) final[q.id] = mapped
        else { final[q.id] = t('chat.questions.aiDecisionAnswer'); delegated.add(q.id) }
      } else if (raw !== undefined && raw !== null && raw !== '' && raw !== OTHER) {
        // 带预览图的选项：答案写它给人看的名字（「墨绿 + 暖金」），不写内部取值（forest）——
        // 这条答案会原样出现在用户自己那条消息里
        final[q.id] = q.kind === 'svg-options'
          ? (q.options as SvgOption[]).find(option => option?.value === raw)?.label || raw
          : raw
      } else {
        final[q.id] = t('chat.questions.aiDecisionAnswer')
        delegated.add(q.id)
      }
    }
    // 附件平铺走 sendMessage 现有管线；归属关系写进对应题目的答案文本——模型收到的是
    // "班级学情: xxx（本题附材料：作业1.jpg、图片 2 张）"，不用再猜哪份材料回答哪道题
    const allImages: string[] = []
    const allFiles: FileAttachmentData[] = []
    for (const q of questions) {
      const imgs = zoneImages[q.id] || []
      const files = zoneFiles[q.id] || []
      if (imgs.length === 0 && files.length === 0) continue
      const parts: string[] = []
      if (files.length > 0) parts.push(files.map(f => f.fileName).join(t('chat.questions.fileSeparator')))
      if (imgs.length > 0) parts.push(t('chat.questions.imageCount', { count: imgs.length }))
      const note = t('chat.questions.attachedMaterials', {
        parts: parts.join(t('chat.questions.attachmentSeparator'))
      })
      // 传了材料就是答了——别再让"交给 AI 判断"跟在材料后面自相矛盾
      const cur = delegated.has(q.id) ? undefined : final[q.id]
      final[q.id] = Array.isArray(cur) ? [...cur, note] : cur ? `${cur} ${note}` : note
      allImages.push(...imgs)
      allFiles.push(...files)
    }
    onSubmit(final, allImages.length > 0 ? allImages : undefined, allFiles.length > 0 ? allFiles : undefined)
  }

  // 上传位：传文件按钮 + 已选 chips + 拖放。仅在 Agent 对这道题声明 attach:true 时渲染。
  const renderAttachZone = (zone: string, hint: string) => (
    <div
      data-testid="question-attach-zone"
      onDragOver={handleAttachDragOver(zone)}
      onDragLeave={handleAttachDragLeave}
      onDrop={handleAttachDrop(zone)}
      className={`rounded-md border border-dashed p-2.5 transition-colors ${dragZone === zone ? 'border-ink-primary bg-surface-50' : 'border-border-heavy'}`}
    >
      <p className="mb-1.5 text-sw-xs leading-relaxed text-ink-tertiary">{hint}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          data-testid="question-attach-zone-btn"
          icon={<Paperclip />}
          onClick={() => { fileInputZone.current = zone; fileInputRef.current?.click() }}
        >
          {t('chat.questions.uploadFile')}
        </Button>
        {uploading && fileInputZone.current === zone && <span className="text-sw-xs text-ink-tertiary">{t('chat.questions.uploading')}</span>}
        {(zoneFiles[zone] || []).map((f, i) => (
          <span key={`qf${i}`} className="inline-flex items-center gap-1 rounded bg-surface-100 px-2 py-0.5 text-sw-xs text-ink-secondary">
            <FileText className="h-3 w-3" />
            {f.fileName}
            <button type="button" onClick={() => removePendingFile(zone, i)} aria-label={t('chat.pending.remove')} className="ml-0.5 text-ink-tertiary hover:text-ink-primary"><X className="h-2.5 w-2.5" /></button>
          </span>
        ))}
        {(zoneImages[zone] || []).map((img, i) => (
          <div key={`qi${i}`} className="group relative">
            <img src={`data:image/jpeg;base64,${img}`} alt="" className="h-8 w-8 rounded border border-border object-cover" />
            <button type="button" onClick={() => removePendingImage(zone, i)} aria-label={t('chat.pending.remove')} className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-surface-600 text-white opacity-0 transition-opacity group-hover:opacity-100"><X className="h-2 w-2" /></button>
          </div>
        ))}
      </div>
      {attachNoticeKey && <p className="mt-1.5 text-sw-xs text-warning">{t(attachNoticeKey)}</p>}
    </div>
  )

  /** 记号：圆里一个点 = 单选，方里一个勾 = 多选（没选中时点 / 勾是透明的，见 .op-option-mark） */
  const mark = (multi: boolean) => (
    <span className="op-option-mark" data-shape={multi ? 'square' : undefined} aria-hidden>
      {multi ? <Check strokeWidth={3} /> : <i />}
    </span>
  )

  const renderControl = (q: Question) => {
    if (q.kind === 'text-options') {
      const raw = valueOf(q)
      const multi = !!q.multi
      const labels = q.options.map(optionText).filter(Boolean)
      const compact = labels.every(label => displayWidth(label) <= COMPACT_OPTION_WIDTH)
      const otherPicked = raw === OTHER || (Array.isArray(raw) && raw.includes(OTHER))
      return (
        <div className="space-y-2">
          {multi && <div className="text-sw-xs text-ink-tertiary">{t('chat.questions.multiHint')}</div>}
          <div
            className="grid gap-2"
            style={compact ? { gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 132px), 1fr))' } : undefined}
          >
            {[...labels, OTHER].map(value => {
              const selected = multi ? Array.isArray(raw) && raw.includes(value) : raw === value
              return (
                <button
                  key={value}
                  type="button"
                  className="op-option"
                  aria-pressed={selected}
                  onClick={() => (multi ? toggleMulti(q, value) : pickSingle(q, value))}
                >
                  {mark(multi)}
                  <span className="min-w-0 flex-1">{value === OTHER ? t('chat.questions.other') : value}</span>
                </button>
              )
            })}
          </div>
          {otherPicked && (
            <input
              type="text"
              autoFocus
              value={otherText[q.id] || ''}
              onChange={e => setOtherText(p => ({ ...p, [q.id]: e.target.value }))}
              placeholder={t('chat.questions.otherPlaceholder')}
              className="op-input op-enter"
            />
          )}
        </div>
      )
    }
    if (q.kind === 'svg-options') {
      // 想并排几张：2 张或 4 张排两列（4 张正好两行，不落单一张），其余三列。
      // 每张最窄 120——地方不够时（挂靠 400 宽）自动少排一列；整组限宽，面板拉得很宽时预览图不跟着变成海报
      const count = q.options.filter(opt => opt?.value).length
      const columns = count <= 2 || count === 4 ? 2 : 3
      const gaps = (columns - 1) * 10
      return (
        <div
          className="grid gap-2.5"
          style={{
            gridTemplateColumns: `repeat(auto-fill, minmax(max(120px, calc((100% - ${gaps}px) / ${columns} - 0.5px)), 1fr))`,
            maxWidth: columns * 220 + gaps
          }}
        >
          {q.options.map((opt: SvgOption) => {
            // 规范化理应已经丢弃无 value 的元素，这里再兜一次防坏数据崩渲染
            if (!opt?.value) return null
            const selected = valueOf(q) === opt.value
            const previewKey = `${q.id}::${opt.value}`
            // 预览一律以 <img> 呈现（img 里的 SVG 不执行脚本、不发请求），绝不把模型给的标记插进宿主 DOM。
            // 规范化漏网的预览（解析器差异、超大图解码失败）在 onError 里降级，用户不该看到裂图图标。
            const imageUrl = brokenPreviews[previewKey] ? null : questionsPreviewImageUrl(opt.svg)
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={selected}
                onClick={() => pickSingle(q, opt.value)}
                className="op-option-tile"
                title={opt.label || opt.value}
              >
                <span className="op-option-tile-preview">
                  {imageUrl && (
                    <img
                      src={imageUrl}
                      alt=""
                      draggable={false}
                      className="h-full w-full object-cover"
                      onError={() => setBrokenPreviews(prev => ({ ...prev, [previewKey]: true }))}
                    />
                  )}
                </span>
                <span className="op-option-tile-label">
                  {mark(false)}
                  <span className="line-clamp-2 min-w-0 flex-1 break-words">{opt.label || opt.value}</span>
                </span>
              </button>
            )
          })}
        </div>
      )
    }
    if (q.kind === 'slider') {
      const value = Number(valueOf(q) ?? q.min)
      const pct = q.max > q.min ? Math.round(((value - q.min) / (q.max - q.min)) * 100) : 0
      return (
        <div>
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={q.min}
              max={q.max}
              step={q.step || 1}
              value={value}
              onChange={e => set(q.id, Number(e.target.value))}
              className="op-range flex-1"
              style={{ '--op-range-pct': `${pct}%` } as CSSProperties}
            />
            <span className="min-w-[44px] rounded-md bg-surface-100 px-2 py-0.5 text-center text-sw-sm font-medium tabular-nums text-ink-primary">
              {value}
            </span>
          </div>
          {/* 两头的刻度：右边空出数值那一块的宽度，和滑轨两端对齐 */}
          <div className="mr-[56px] flex justify-between text-sw-xs tabular-nums text-ink-tertiary">
            <span>{q.min}</span>
            <span>{q.max}</span>
          </div>
        </div>
      )
    }
    if (q.kind === 'freeform') {
      return (
        <textarea
          value={valueOf(q) || ''}
          onChange={e => set(q.id, e.target.value)}
          placeholder={q.placeholder}
          rows={3}
          className="op-input resize-y"
        />
      )
    }
    if (q.kind === 'multi-chip') {
      const cur: string[] = Array.isArray(valueOf(q)) ? valueOf(q) : []
      return (
        <div className="space-y-2">
          <div className="text-sw-xs text-ink-tertiary">{t('chat.questions.multiHint')}</div>
          <div className="flex flex-wrap gap-1.5">
            {q.options.map((opt: unknown) => {
              const value = optionText(opt)
              if (!value) return null
              const selected = cur.includes(value)
              return (
                <button
                  key={value}
                  type="button"
                  className="op-choice op-choice-chip gap-1"
                  aria-pressed={selected}
                  onClick={() => toggleMulti(q, value)}
                >
                  {selected && <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden />}
                  {value}
                </button>
              )
            })}
          </div>
        </div>
      )
    }
    return null
  }

  const total = questions.length

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="questions-page">
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* 内容列限宽：面板拉宽时题目不跟着拉成一行上千像素 */}
        <div className="mx-auto w-full max-w-[680px] px-5 pb-6 pt-6">
          <h1 className="text-sw-lg font-semibold leading-snug text-ink-primary">{title || t('chat.questions.defaultTitle')}</h1>
          {/* 一道题都还没到时不写这句：此刻两条文案哪条成立都还不知道，先写一条再被换掉，等于承诺打了个折 */}
          {total > 0 && (
            <p className="mt-1.5 text-sw-sm leading-relaxed text-ink-secondary">
              {hasAiDelegation ? t('chat.questions.delegationDescription') : t('chat.questions.personalDecisionDescription')}
            </p>
          )}

          {/* 流式空档：标题已到、第一道题还没闭合时不留一片白 */}
          {streaming && total === 0 && (
            <div data-testid="questions-skeleton" className="mt-6 space-y-7" aria-hidden="true">
              {[0, 1, 2].map(i => (
                <div key={i} className="animate-pulse space-y-3">
                  <div className="h-3.5 rounded bg-surface-100" style={{ width: `${44 - i * 7}%` }} />
                  <div className="space-y-2">
                    <div className="h-9 rounded-md bg-surface-100" />
                    <div className="h-9 rounded-md bg-surface-100" />
                  </div>
                </div>
              ))}
            </div>
          )}

          <ol className="mt-2 divide-y divide-border">
            {questions.map((q: Question, index: number) => {
              const required = isRequired(q)
              const answered = isAnswered(q) || hasAttachment(q)
              const missing = showMissing && required && !answered
              return (
                <li
                  key={q.id || index}
                  ref={el => { if (q.id) questionRefs.current[q.id] = el }}
                  data-testid={missing ? 'question-missing' : 'question-item'}
                  data-answered={answered || undefined}
                  className="op-enter flex gap-3 py-6"
                >
                  {/* 被拦下的必答题：题号换成警示色，一眼找到是哪道 */}
                  <span className={`op-question-index mt-px ${missing ? 'bg-warning-bg text-warning' : ''}`} data-answered={answered || undefined} aria-hidden>
                    {answered ? <Check strokeWidth={3} /> : index + 1}
                  </span>
                  <div className="min-w-0 flex-1 space-y-3">
                    <div>
                      <div className="flex items-baseline gap-2 text-sw-base font-medium leading-snug text-ink-primary">
                        <span className="min-w-0">{q.title}</span>
                        {required && (
                          <span className="shrink-0 rounded bg-warning-bg px-1.5 py-px text-sw-xs font-normal text-warning">
                            {t('chat.questions.requiredBadge')}
                          </span>
                        )}
                      </div>
                      {q.subtitle && <div className="mt-1 text-sw-sm leading-relaxed text-ink-secondary">{q.subtitle}</div>}
                    </div>
                    {renderControl(q)}
                    {/* 题内上传位——模型声明"这道题的最准答案是一份原件"时长在题下，材料随答案标注归属 */}
                    {q.attach === true && q.id && renderAttachZone(q.id, q.attachHint || t('chat.questions.defaultAttachHint'))}
                  </div>
                </li>
              )
            })}
          </ol>

          {attachQuestions.length > 0 && (
            <input
              ref={fileInputRef}
              type="file"
              multiple
              data-testid="questions-file-input"
              className="hidden"
              onChange={handleFileInputChange}
            />
          )}
        </div>
      </div>

      {/* 底部操作栏：在滚动区之外，题再多也一直看得见 */}
      <div className="shrink-0 border-t border-border bg-surface-0 dark:bg-surface-50">
        <div className="mx-auto flex w-full max-w-[680px] flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3">
          <div className="min-w-0 flex-1 text-sw-sm text-ink-tertiary">
            {showMissing && missingRequired.length > 0 ? (
              <span data-testid="questions-required-notice" className="text-warning">
                {t('chat.questions.requiredNotice', { count: missingRequired.length })}
              </span>
            ) : streaming ? (
              <span data-testid="questions-streaming" className="inline-flex items-center gap-2">
                <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-success" />
                {t('chat.questions.generating')}
              </span>
            ) : (
              <span data-testid="questions-progress" className="tabular-nums">
                {t('chat.questions.progress', { answered: answeredCount, total })}
              </span>
            )}
          </div>
          {/* 题目到齐之前不能提交：后面可能还有必答题 */}
          {!streaming && (
            <Button variant="primary" data-testid="questions-submit" onClick={handleSubmit}>
              {t('chat.questions.submit')}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
