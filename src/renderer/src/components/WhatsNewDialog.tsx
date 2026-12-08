import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Cloud, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { AgentMark, type ExpressionId, type AccessoryId, type MarkHue } from './agent-mark'
import { Ln, PanelBody, Scene, Win } from './OnboardingOverlay'
import { Button, IconButton } from './ui'

interface WhatsNewApi {
  getOnboardingStatus?: () => Promise<{ completed: boolean; whatsNew?: boolean }>
  markWhatsNewSeen?: () => Promise<{ ok: boolean }>
}

/**
 * WhatsNewDialog — 装上新版后第一次打开时摆一次的「这次更新了什么」。
 *
 * 触发：主进程说该摆了（`onboarding:status` 的 whatsNew，规则在 shared/whats-new.ts）；
 * 设置 → 关于「看这次更新了什么」发 `openpipal:show-whats-new` 随时重看。
 * 关掉（知道了 / × / Esc / 点外面）就记成看过，之后不再自己弹。
 *
 * 上半张是核心功能的动画介绍，和首启引导一个画法（代码画的示意 + Mark 一路走过去）；
 * 下半张把其余的变化分成「新功能」「修复问题」两栏列出来。
 * 发版时改文案：i18n 的 `whatsNew` 一段 + 下面三张表里的 key。
 */

type HighlightKey = 'apps' | 'projects' | 'cloud' | 'workspace'

interface Highlight {
  key: HighlightKey
  expression: ExpressionId
  accessory: AccessoryId
  hue: MarkHue
  /** Mark 在图里的落点（百分比）。约定同首启引导：永远压在白色示意窗口上 */
  mark: { left: string; top: string }
}

const HIGHLIGHTS: Highlight[] = [
  { key: 'apps', expression: 'happy', accessory: 'none', hue: 'blue', mark: { left: '75.5%', top: '56%' } },
  { key: 'projects', expression: 'focused', accessory: 'none', hue: 'blue', mark: { left: '27%', top: '53%' } },
  { key: 'cloud', expression: 'curious', accessory: 'none', hue: 'blue', mark: { left: '70%', top: '60%' } },
  { key: 'workspace', expression: 'proud', accessory: 'none', hue: 'blue', mark: { left: '25%', top: '42%' } },
]

const FEATURES = ['plan', 'goal', 'questions', 'plugins', 'projectFromChat', 'acp', 'reviewer', 'models', 'updates'] as const
const FIXES = ['strictProvider', 'newChat', 'archive', 'goalKept', 'git', 'toolCards', 'voice', 'deleteCard', 'security'] as const

/** 每张图停多久再自己换下一张。放到最后一张就停，不循环——空闲时页面要是静止的 */
const AUTO_ADVANCE_MS = 4200
const GLIDE = 'left 0.7s cubic-bezier(0.3, 1.25, 0.4, 1), top 0.7s cubic-bezier(0.3, 1.25, 0.4, 1)'

function motionReduced(): boolean {
  return document.documentElement.dataset.swReducedMotion === 'always'
    || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

export function WhatsNewDialog(): JSX.Element | null {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  const [index, setIndex] = useState(0)
  const [auto, setAuto] = useState(true)

  useEffect(() => {
    let cancelled = false
    const api = window.api as typeof window.api & WhatsNewApi
    void api.getOnboardingStatus?.().then(res => {
      if (!cancelled && res?.whatsNew === true) setVisible(true)
    })
    const replay = (): void => { setIndex(0); setAuto(true); setVisible(true) }
    window.addEventListener('openpipal:show-whats-new', replay)
    return () => {
      cancelled = true
      window.removeEventListener('openpipal:show-whats-new', replay)
    }
  }, [])

  const close = (): void => {
    setVisible(false)
    void (window.api as typeof window.api & WhatsNewApi).markWhatsNewSeen?.()
  }
  /** 人自己翻过之后就不再自动换——别和他抢 */
  const go = (next: number): void => {
    setAuto(false)
    setIndex(Math.max(0, Math.min(HIGHLIGHTS.length - 1, next)))
  }

  useEffect(() => {
    if (!visible || !auto || index >= HIGHLIGHTS.length - 1 || motionReduced()) return
    const timer = window.setTimeout(() => setIndex(index + 1), AUTO_ADVANCE_MS)
    return () => window.clearTimeout(timer)
  }, [visible, auto, index])

  useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent): void => {
      // 焦点在按钮上时 Enter 已经触发了它的点击，这里不再多关一次
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.target as HTMLElement)?.tagName !== 'BUTTON')) close()
      else if (e.key === 'ArrowRight') go(index + 1)
      else if (e.key === 'ArrowLeft') go(index - 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, index])

  if (!visible) return null
  const current = HIGHLIGHTS[index]

  return (
    <div
      data-testid="whats-new"
      className="absolute inset-0 z-[60] flex items-center justify-center bg-surface-overlay p-4"
      onClick={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('whatsNew.title')}
        className="op-pop flex max-h-full w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-border bg-surface-primary shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 py-3 pl-5 pr-3">
          <h2 className="text-sw-lg font-semibold text-ink-primary">{t('whatsNew.title')}</h2>
          <IconButton label={t('whatsNew.close')} icon={<X size={16} />} data-testid="whats-new-close" onClick={close} />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
          {/* 核心功能：一张图讲一件，Mark 从一张走到下一张 */}
          <div
            aria-hidden
            className="relative aspect-[8/5] w-full overflow-hidden rounded-lg bg-gradient-to-br from-brand-400 to-brand-600 dark:from-brand-600 dark:to-brand-800"
          >
            <div className="absolute inset-0 bg-[radial-gradient(120%_90%_at_18%_-10%,rgba(255,255,255,0.38),transparent_55%)] dark:bg-[radial-gradient(120%_90%_at_18%_-10%,rgba(255,255,255,0.14),transparent_55%)]" />
            <Scene active={index === 0}><SceneApps /></Scene>
            <Scene active={index === 1}><SceneProjects /></Scene>
            <Scene active={index === 2}><SceneCloud /></Scene>
            <Scene active={index === 3}><SceneWorkspace /></Scene>
            <div
              className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-1/2 drop-shadow-lg max-[480px]:scale-75"
              style={{ left: current.mark.left, top: current.mark.top, transition: GLIDE }}
            >
              <AgentMark size={46} animated expression={current.expression} accessory={current.accessory} hue={current.hue} />
            </div>
          </div>

          {/* 四段说明叠在同一格里，只显示当前那段：这一块的高度按最长的那段算，换图时下面的清单不跳 */}
          <div className="mt-4 grid">
            {HIGHLIGHTS.map((item, i) => (
              <div
                key={item.key}
                aria-hidden={i !== index}
                className={`col-start-1 row-start-1 transition-opacity duration-200 ${i === index ? 'opacity-100' : 'pointer-events-none opacity-0'}`}
              >
                <h3 data-testid={i === index ? 'whats-new-highlight-title' : undefined} className="text-sw-base font-semibold text-ink-primary">
                  {t(`whatsNew.highlights.${item.key}.title`)}
                </h3>
                <p className="mt-1 text-sw-sm leading-relaxed text-ink-secondary">{t(`whatsNew.highlights.${item.key}.description`)}</p>
              </div>
            ))}
          </div>

          <div className="mt-2 flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              {HIGHLIGHTS.map((item, i) => (
                <button
                  key={item.key}
                  type="button"
                  data-testid={`whats-new-dot-${i}`}
                  aria-label={t(`whatsNew.highlights.${item.key}.title`)}
                  aria-current={i === index}
                  onClick={() => go(i)}
                  className="flex h-6 items-center"
                >
                  <span className={`block h-1.5 rounded-full transition-all duration-300 ${i === index ? 'w-5 bg-ink-primary' : 'w-1.5 bg-border-heavy'}`} />
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1">
              <IconButton size="sm" label={t('whatsNew.previous')} icon={<ChevronLeft size={16} />} disabled={index === 0} onClick={() => go(index - 1)} />
              <IconButton
                size="sm"
                label={t('whatsNew.next')}
                icon={<ChevronRight size={16} />}
                data-testid="whats-new-next"
                disabled={index === HIGHLIGHTS.length - 1}
                onClick={() => go(index + 1)}
              />
            </div>
          </div>

          <ChangeList tone="success" title={t('whatsNew.sections.features')} items={FEATURES.map(key => t(`whatsNew.features.${key}`))} />
          <ChangeList tone="info" title={t('whatsNew.sections.fixes')} items={FIXES.map(key => t(`whatsNew.fixes.${key}`))} />
        </div>

        <div className="flex shrink-0 justify-end border-t border-border-light px-5 py-3">
          <Button variant="primary" data-testid="whats-new-done" onClick={close}>{t('whatsNew.done')}</Button>
        </div>
      </div>
    </div>
  )
}

/** 一类变化：带色的小标题 + 一条条大白话 */
function ChangeList({ tone, title, items }: { tone: 'success' | 'info'; title: string; items: string[] }): JSX.Element {
  return (
    <section className="mt-6" data-testid={`whats-new-list-${tone}`}>
      <h3 className={`flex items-center gap-3 text-sw-sm font-semibold ${tone === 'success' ? 'text-success' : 'text-info'}`}>
        {title}
        <span className="h-px flex-1 bg-border-light" />
      </h3>
      <ul className="mt-2 space-y-1.5">
        {items.map(item => (
          <li key={item} className="flex gap-2 text-sw-sm leading-relaxed text-ink-primary">
            <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-ink-tertiary" />
            <span className="min-w-0">{item}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/* ────────── 四张图：全代码示意，积木和首启引导共用 ────────── */

/** ① 应用：左栏钉着几个应用，点开的那个是一块小看板；右边一栏是这个应用自己的 Pal */
function SceneApps(): JSX.Element {
  return (
    <Win className="left-[12%] top-[14%] h-[70%] w-[76%]">
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[13%] shrink-0 flex-col items-center gap-1.5 border-r border-surface-100 bg-surface-50 py-2 dark:border-surface-200 dark:bg-surface-200/60">
          <div className="aspect-square w-3/5 rounded-md bg-brand-500" />
          <div className="aspect-square w-3/5 rounded-md bg-surface-200 dark:bg-surface-300" />
          <div className="aspect-square w-3/5 rounded-md bg-surface-200 dark:bg-surface-300" />
          <div className="mt-auto aspect-square w-3/5 rounded-md border border-dashed border-surface-300" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2 p-2.5">
          <Ln className="w-1/4" />
          <div className="grid min-h-0 flex-1 grid-cols-2 gap-1.5">
            {[3, 2].map((cards, column) => (
              <div key={column} className="space-y-1.5 rounded-md bg-surface-50 p-1.5 dark:bg-surface-200/60">
                {Array.from({ length: cards }, (_, i) => (
                  <div key={i} className="space-y-1 rounded border border-surface-100 bg-surface-0 p-1 dark:border-surface-200 dark:bg-surface-100">
                    <Ln className={`h-1 ${i % 2 ? 'w-2/3' : 'w-4/5'}`} />
                    {column === 0 && i === 0 && <div className="h-1 w-1/3 rounded-full bg-brand-300" />}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
        {/* 应用自己的 Pal：一句话 + 输入胶囊，Mark 落在这一栏 */}
        <div className="flex w-[30%] shrink-0 flex-col gap-1.5 border-l border-surface-100 p-2 dark:border-surface-200">
          <div className="h-4 w-4/5 rounded-lg rounded-bl-sm bg-surface-100 dark:bg-surface-200" />
          <div className="mt-auto h-5 rounded-full border border-surface-200 dark:border-surface-300" />
        </div>
      </div>
    </Win>
  )
}

/** ② 项目：左边一条主对话（Mark 在这儿管全局），右边是分出去的后台任务——做完的、在做的、排着的 */
function SceneProjects(): JSX.Element {
  return (
    <Win className="left-[8%] top-[14%] h-[70%] w-[84%]">
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[46%] shrink-0 flex-col border-r border-surface-100 dark:border-surface-200">
          <PanelBody />
        </div>
        <div className="min-w-0 flex-1 space-y-1.5 bg-surface-50 p-2.5 dark:bg-surface-200/60">
          {(['done', 'done', 'running', 'queued'] as const).map((state, i) => (
            <div key={i} className="flex items-center gap-1.5 rounded-md border border-surface-100 bg-surface-0 px-1.5 py-1.5 dark:border-surface-200 dark:bg-surface-100">
              <div
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                  state === 'done' ? 'bg-brand-500' : state === 'running' ? 'border-2 border-brand-500' : 'border border-surface-300'
                }`}
              />
              <Ln className={`h-1 ${i % 2 ? 'w-1/2' : 'w-2/3'}`} />
              <div className={`ml-auto h-2 w-6 shrink-0 rounded-full ${state === 'running' ? 'bg-brand-200 dark:bg-brand-900/50' : 'bg-surface-100 dark:bg-surface-200'}`} />
            </div>
          ))}
        </div>
      </div>
    </Win>
  )
}

/** ③ 云端电脑：左边是你这台上的对话（开关开着），活顺着通道落到右边那台云上的电脑里 */
function SceneCloud(): JSX.Element {
  return (
    <>
      <Win className="left-[6%] top-[26%] h-[46%] w-[24%]">
        <div className="flex items-center gap-1.5 px-2 pt-1.5">
          <Ln className="h-1 w-1/3" />
          <div className="ml-auto flex h-2.5 w-5 shrink-0 items-center justify-end rounded-full bg-brand-500 px-px">
            <div className="h-2 w-2 rounded-full bg-surface-0" />
          </div>
        </div>
        <PanelBody />
      </Win>
      <div className="absolute left-[31.5%] top-[48.5%] w-[9%] border-t-2 border-dashed border-surface-0" />
      <Win className="left-[42%] top-[14%] h-[68%] w-[51%]">
        <div className="flex h-6 shrink-0 items-center gap-1.5 border-b border-surface-100 bg-surface-50 px-2 text-surface-400 dark:border-surface-300 dark:bg-surface-200">
          <Cloud size={12} />
          <Ln className="h-1 w-1/4" />
        </div>
        <div className="min-h-0 flex-1 space-y-1.5 p-2.5">
          {['w-3/5', 'w-2/5', 'w-1/2'].map((width, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-500" />
              <Ln className={`h-1 ${width}`} />
            </div>
          ))}
        </div>
      </Win>
    </>
  )
}

/** ④ 新界面：左边对话（过程收成一行、计划钉在输入框上方），右边一块面板、一条标签栏，摆着成品 */
function SceneWorkspace(): JSX.Element {
  return (
    <Win className="left-[8%] top-[12%] h-[74%] w-[84%]">
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[44%] shrink-0 flex-col gap-1.5 p-2">
          <div className="h-4 w-4/5 self-end rounded-lg rounded-br-sm bg-brand-100 dark:bg-brand-900/40" />
          <div className="flex items-center gap-1">
            <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-500" />
            <Ln className="h-1 w-2/5" />
          </div>
          <div className="mt-auto flex items-center gap-1 rounded-md border border-surface-200 px-1.5 py-1 dark:border-surface-300">
            <div className="h-1.5 w-1.5 shrink-0 rounded-sm bg-brand-500" />
            <Ln className="h-1 w-1/2" />
            <div className="ml-auto h-1 w-3 shrink-0 rounded-full bg-surface-200 dark:bg-surface-300" />
          </div>
          <div className="h-5 rounded-full border border-surface-200 dark:border-surface-300" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col border-l border-surface-100 bg-surface-50 dark:border-surface-200 dark:bg-surface-200/60">
          <div className="flex h-5 shrink-0 items-end gap-1 border-b border-surface-100 px-1.5 dark:border-surface-300">
            <div className="h-3.5 w-1/4 rounded-t bg-surface-0 dark:bg-surface-100" />
            <div className="h-3.5 w-1/5 rounded-t bg-surface-100 dark:bg-surface-200" />
            <div className="h-3.5 w-1/5 rounded-t bg-surface-100 dark:bg-surface-200" />
          </div>
          <div className="min-h-0 flex-1 p-2">
            <div className="flex h-full flex-col overflow-hidden rounded-md border border-surface-100 bg-surface-0 dark:border-surface-200 dark:bg-surface-100">
              <div className="h-2/5 bg-brand-200 dark:bg-brand-900/50" />
              <div className="space-y-1.5 p-2">
                <Ln className="w-3/5" />
                <Ln className="h-1 w-full" />
                <Ln className="h-1 w-2/3" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </Win>
  )
}
