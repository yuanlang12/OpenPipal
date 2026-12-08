/**
 * SelfCheckPreview —— Agent 自检（render_artifact）时钉在输入框上方的实时画面卡
 *
 * 对标官方 Claude Design：「Checking the design for issues…」+ 设备外框里的当前作品。
 * 位置是输入框上方的固定槽（和目标那一行、「需要你」的卡同一层），不在对话流里
 * ——流里的东西会滚走、流式一结束就消失，而自检恰恰是用户最该看见的一步（真渲染发生在
 * 主进程 show:false 的隐藏窗口里，此前用户只看得到一行转圈）。
 * 长相按 docs/claude/design-system.md：一张安静的卡（样式 .op-selfcheck），左右和输入框对齐；
 * 栏够宽时画面在左、结论和问题清单在右，栏窄（挂靠）时结论一行在上、画面在下。
 *
 * 生命周期：自检开始 → 出现；自检结束 → **不自动关闭**，收结论继续挂着（用户要看得见这一步）。
 * 关闭有三条路，都走同一个 close()：用户点 ✕；切会话（别把上一个会话的稿子挂在这儿）；
 * **用户在本会话又发了一条消息**（2026-08-14 所有者裁决：人一开口提修改，旧画面就没有留存
 * 价值了；合盖收起态同样关）。
 *
 * 渲染走 dcRuntime 的同一组装配函数（isDcHtml/inlineDcRuntime/inlineDcArtifactSiblings），
 * 与 HtmlPreview 同源；这里刻意不带 bridge/tweak/sidecar——它是缩略画面，不是可交互预览。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import { ScanSearch, CheckCircle2, AlertTriangle, Circle, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useLiveStreamStore } from '../stores/liveStreamStore'
import { useChatStore } from '../stores/chatStore'
import { useArtifactStore } from '../stores/artifactStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { isDcHtml, inlineDcRuntime, inlineDcSiblings, inlineDcArtifactSiblings, inlineKnownScriptSiblings } from './artifacts/dcRuntime'
import { stripDcSuffix } from '../utils/format'
import { IconButton } from './ui'
import {
  SELF_CHECK_TOOL, FRAME_SPEC, FrameKind,
  pickFrame, parseSelfCheckVerdict, parseSelfCheckProblems, resolveSelfCheckTarget, latestSelfCheckResultMessage, isVisualArtifactType,
  renderInputsFingerprint,
  type SelfCheckVerdict,
} from '../chat/selfCheck'

// ---- 卡片状态（模块级 store：切视图/重挂载不丢，"不自动关闭"才站得住）----

interface SelfCheckState {
  open: boolean
  collapsed: boolean
  artifactId: string | null
  phase: 'running' | 'done'
  verdict: SelfCheckVerdict | null
  /** 结论对应的那一版内容指纹——当前内容与之不符 = 结论说的是旧版本，徽标降级为"已过时" */
  verdictFp: string | null
  /** 这次自检列出来的问题原话（工具结果里的每一条），卡上摆前几条 */
  problems: string[]
  begin: (artifactId: string) => void
  finish: (verdict: SelfCheckVerdict | null, fp: string | null, problems?: string[]) => void
  close: () => void
  toggleCollapsed: () => void
}

export const useSelfCheckStore = create<SelfCheckState>((set) => ({
  open: false,
  collapsed: false,
  artifactId: null,
  phase: 'running',
  verdict: null,
  verdictFp: null,
  problems: [],
  begin: (artifactId) => set({ open: true, collapsed: false, artifactId, phase: 'running', verdict: null, verdictFp: null, problems: [] }),
  finish: (verdict, fp, problems = []) => set(s => (s.open ? { phase: 'done', verdict, verdictFp: fp, problems } : s)),
  close: () => set({ open: false, artifactId: null, verdict: null, verdictFp: null, problems: [] }),
  toggleCollapsed: () => set(s => ({ collapsed: !s.collapsed }))
}))

// ---- 设备外框 ----

function DeviceFrame({ kind, children }: { kind: FrameKind; children: React.ReactNode }): JSX.Element {
  const { w, vw, vh } = FRAME_SPEC[kind]
  const h = Math.round((w * vh) / vw)
  const screen = (
    <div className="relative overflow-hidden bg-white" style={{ width: w, height: h }}>
      {children}
    </div>
  )
  if (kind === 'phone') {
    return (
      <div className="relative rounded-[20px] border-[5px] border-surface-800 dark:border-surface-700 overflow-hidden">
        {screen}
        <div className="absolute top-[3px] left-1/2 -translate-x-1/2 w-8 h-[5px] rounded-full bg-surface-800 dark:bg-surface-700" />
      </div>
    )
  }
  if (kind === 'wide') {
    return (
      <div className="rounded-md border border-border overflow-hidden">
        {screen}
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center">
      <div className="rounded-t-md rounded-b-sm border-[5px] border-b-[6px] border-surface-800 dark:border-surface-700 overflow-hidden">
        {screen}
      </div>
      {/* 笔记本底座：比屏幕略宽的一条，够读出"这是台电脑"就行，不做拟物投影 */}
      <div className="h-[5px] rounded-b-md bg-surface-700" style={{ width: w + 34 }} />
    </div>
  )
}

/** 盖上的样子：只剩一条合起的机身。收起态必须留个可点的实体，否则盖上了就再也打不开 */
function ClosedLid({ kind }: { kind: FrameKind }): JSX.Element {
  const { t } = useTranslation()
  const { w } = FRAME_SPEC[kind]
  return (
    <div className="flex flex-col items-center gap-1.5 py-1">
      <div
        className="h-2.5 rounded-md bg-surface-800 dark:bg-surface-700"
        style={{ width: w + 34 }}
      />
      <span className="text-sw-xs text-ink-tertiary">{t('artifacts.selfCheck.closedHint')}</span>
    </div>
  )
}

// ---- 卡片本体 ----

export function SelfCheckPreview(): JSX.Element | null {
  const { t } = useTranslation()
  const toolStatus = useLiveStreamStore(s => s.toolStatus)
  const conversationId = useChatStore(s => s.activeConversationId)
  const artifacts = useArtifactStore(s => s.artifacts)
  const latestResultMessage = useChatStore(s => latestSelfCheckResultMessage(s.messages))
  const { open, collapsed, artifactId, phase, verdict, verdictFp, problems } = useSelfCheckStore()
  // 画面是哪个产物的哪一版。v 每排好一版加一，用作 iframe 的 key——每一版都是一个新的 iframe（原因见下面装配处）
  const [frame, setFrame] = useState<{ id: string; html: string; v: number } | null>(null)
  const runningRef = useRef(false)
  const handledResultRef = useRef<string | null>(
    latestResultMessage ? `${latestResultMessage.id}\u0000${latestResultMessage.content}` : null
  )

  // 自检开始/结束。toolStatus 存的就是工具名（liveStreamStore.setToolStatus(name)）
  useEffect(() => {
    const store = useSelfCheckStore.getState()
    if (toolStatus === SELF_CHECK_TOOL) {
      if (runningRef.current) return
      runningRef.current = true
      // 记住开始前的旧结论。若工具结束时没有带回新结果，绝不能拿旧结果冒充本次复检。
      const previousResult = latestSelfCheckResultMessage(useChatStore.getState().messages)
      handledResultRef.current = previousResult
        ? `${previousResult.id}\u0000${previousResult.content}`
        : null
      const list = useArtifactStore.getState().artifacts
      const id = resolveSelfCheckTarget(useChatStore.getState().messages, list)
      // path 模式自检（设计系统 specimen/ui_kit）本轮没产出会话产物 → 这一版不弹卡
      if (id) store.begin(id)
      return
    }
    if (runningRef.current) {
      runningRef.current = false
      // 兼容旧后端/插件没有返回结论文本的情况：工具确实结束了，就先落到中性完成态。
      // 若同一事件随后写入新的工具结果，下面以消息为准的 effect 会立即覆盖它。
      const targetId = store.artifactId
      const list = useArtifactStore.getState().artifacts
      const target = targetId ? list.find(a => a.id === targetId) || null : null
      store.finish(null, renderInputsFingerprint(target, list))
    }
  }, [toolStatus])

  // 工具结果消息才是自检结论的权威来源。不能只靠 toolStatus 的字符串边沿：连续两个工具事件
  // 可能在同一渲染批次内从 render_artifact → null，组件看不到中间态，旧的“1 个问题”就会
  // 永远留在卡上。只要有一条新的 render_artifact 结果落进消息历史，就用它覆盖旧结论。
  useEffect(() => {
    if (!latestResultMessage || toolStatus === SELF_CHECK_TOOL) return
    const signature = `${latestResultMessage.id}\u0000${latestResultMessage.content}`
    if (handledResultRef.current === signature) return
    const store = useSelfCheckStore.getState()
    if (!store.open || !store.artifactId) {
      handledResultRef.current = signature
      return
    }
    const list = useArtifactStore.getState().artifacts
    const target = list.find(a => a.id === store.artifactId) || null
    store.finish(
      parseSelfCheckVerdict(latestResultMessage.content || ''),
      renderInputsFingerprint(target, list),
      parseSelfCheckProblems(latestResultMessage.content || '')
    )
    handledResultRef.current = signature
  }, [latestResultMessage, toolStatus])

  // 切会话 = 上一份稿子的自检结果失效，直接收起
  useEffect(() => {
    useSelfCheckStore.getState().close()
  }, [conversationId])

  // 用户在本会话又发了一条消息 = 他已经开口提修改，旧自检画面没有留存价值了 → 自动关闭。
  // 走与 ✕ 完全相同的销毁路径（合盖收起态同样关，close 不看 collapsed）。
  // 判据取"最后一条 user 消息的 id 变了"：所有发送入口（回车/点击/语音/重发）都必然经过它，
  // 比在某个具体按钮上挂钩子更不容易漏。选择器返回标量，流式每个 chunk 都不会触发重渲染。
  // 首次观测只记不关——挂载与会话水合那一刻的"从无到有"不是用户发言。
  const lastUserMsgId = useChatStore(s => {
    for (let i = s.messages.length - 1; i >= 0; i--) if (s.messages[i].role === 'user') return s.messages[i].id
    return null
  })
  const seenUserMsgRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (seenUserMsgRef.current !== undefined && seenUserMsgRef.current !== lastUserMsgId) {
      useSelfCheckStore.getState().close()
    }
    seenUserMsgRef.current = lastUserMsgId
  }, [lastUserMsgId])

  const artifact = useMemo(
    () => (artifactId ? artifacts.find(a => a.id === artifactId) || null : null),
    [artifactId, artifacts]
  )

  // 当前渲染输入指纹：与 finish 时记录的不一致 = 结论描述的是旧版本（AI 修完没复检的常见形态）
  const currentFp = useMemo(
    () => renderInputsFingerprint(artifact, artifacts),
    [artifact, artifacts]
  )

  // 装配：与 HtmlPreview 同一组 dcRuntime 函数（缩略画面不带 bridge/sidecar/tweak）
  useEffect(() => {
    if (!open || !artifact) { setFrame(null); return }
    const id = artifact.id
    const src = artifact.content || ''
    let cancelled = false
    const show = (html: string): void => setFrame(prev => ({ id, html, v: (prev?.v ?? 0) + 1 }))
    const build = async (): Promise<void> => {
      if (!isDcHtml(src)) {
        show(inlineKnownScriptSiblings(src))
        return
      }
      // dc 产物要等宿主把场景源码取回来才排得出完整的一页。**一版只上屏一次**：
      // 以前先上一份保底稿、几毫秒后再换成完整稿（给同一个 iframe 连改两次 srcdoc），真 App 里量到过
      // 属性已经是完整稿、里面跑着的却还是先上的那一份——所有者看到的就是空白，或一条「拿不到外部组件」的报错
      // （2026-11-27，同一套代码连跑 4 次坏 3 次）。所以完整稿排好才上屏，而且每一版换一个新的 iframe（key）。
      // 这期间同一个产物的旧画面留着；完整稿排不出来才退到保底稿——保底稿先把场景链的 from 拿掉、挂上依赖门闩
      // （inlineDcSiblings），不让页面自己去取文件。
      try {
        const html = inlineDcRuntime(await inlineDcArtifactSiblings(src, conversationId))
        if (!cancelled) show(html)
      } catch {
        if (!cancelled) show(inlineDcSiblings(inlineDcRuntime(src)))
      }
    }
    void build()
    return () => { cancelled = true }
    // 依赖挂 currentFp 而不是 artifact.content：场景 jsx 被改时薄壳内容一个字节没变，
    // 只盯 content 的话这张缩略图会一直画着旧画面（与"已过时"徽标是同一个坑）
  }, [open, artifact?.id, currentFp, conversationId]) // eslint-disable-line react-hooks/exhaustive-deps

  // 第二道闸：解析阶段已经挑过可视类型，这里再挡一次（id 复用/类型后改都不至于把 JSON 塞进屏幕）
  if (!open || !artifact || !isVisualArtifactType(artifact.type)) return null

  const kind = pickFrame(artifact.content || '')
  const { vw, vh, w } = FRAME_SPEC[kind]
  const scale = w / vw

  const focusInWorkspace = (): void => {
    useWorkspaceStore.getState().openTab({
      kind: 'artifact',
      title: stripDcSuffix(artifact.title) || t('artifacts.common.untitledArtifact'),
      artifactId: artifact.id
    })
  }

  const stale = !!(verdict && verdictFp && currentFp && currentFp !== verdictFp)
  const name = stripDcSuffix(artifact.title) || t('artifacts.common.untitled')

  return (
    // 和输入框同一栏（消息列 880 居中、左右 20），左右都和输入框对齐
    <div className="px-5 pt-2" data-testid="self-check-dock">
      <div className="op-selfcheck-dock mx-auto max-w-[880px]">
        <section className="op-selfcheck op-enter" data-testid="self-check-preview" aria-label={t('artifacts.selfCheck.frameTitle')}>
          {/* 整台电脑就是收起开关：点一下盖上、再点一下打开。iframe 是 pointerEvents:none，
              点击必然落在这个按钮上，不会被里面的页面吃掉 */}
          <div className="op-selfcheck-stage">
            <button
              type="button"
              data-testid="self-check-lid"
              onClick={() => useSelfCheckStore.getState().toggleCollapsed()}
              title={collapsed ? t('artifacts.selfCheck.openLid') : t('artifacts.selfCheck.closeLid')}
              className="op-selfcheck-lid"
            >
              {collapsed ? (
                <ClosedLid kind={kind} />
              ) : (
                <DeviceFrame kind={kind}>
                  {/* 逻辑视口按真机尺寸渲染再整体缩放——直接给 iframe 小尺寸会触发响应式断点，
                      显示的就不是用户最终看到的那一版了 */}
                  <iframe
                    key={frame?.id === artifact.id ? frame.v : 'pending'}
                    data-testid="self-check-frame"
                    srcDoc={frame?.id === artifact.id ? frame.html : undefined}
                    sandbox="allow-scripts"
                    title={t('artifacts.selfCheck.frameTitle')}
                    className="border-0 bg-white"
                    style={{
                      width: vw,
                      height: vh,
                      transform: `scale(${scale})`,
                      transformOrigin: 'top left',
                      pointerEvents: 'none'
                    }}
                  />
                </DeviceFrame>
              )}
            </button>
          </div>
          <div className="op-selfcheck-body">
            <div className="op-selfcheck-head">
              {phase === 'running' ? (
                <>
                  {/* 不转圈：这一轮正在做什么只写在过程行那一处（design-system §5） */}
                  <ScanSearch className="op-selfcheck-icon" strokeWidth={1.75} aria-hidden />
                  <span className="op-selfcheck-status">{t('artifacts.selfCheck.checking')}</span>
                </>
              ) : stale ? (
                <>
                  {/* 结论已过时：只声称"变了"，不猜"修好了"——证据式呈现，绿黄都不装 */}
                  <Circle data-testid="self-check-stale-icon" className="op-selfcheck-icon" strokeWidth={1.75} aria-hidden />
                  <span className="op-selfcheck-status">{t('artifacts.selfCheck.stale')}</span>
                </>
              ) : verdict?.ok === false ? (
                <>
                  <AlertTriangle data-testid="self-check-issues-icon" className="op-selfcheck-icon" data-tone="warning" strokeWidth={1.75} aria-hidden />
                  <span className="op-selfcheck-status">{t('artifacts.selfCheck.issues', { count: verdict.count })}</span>
                </>
              ) : !verdict || verdict.ok === null ? (
                <>
                  <Circle data-testid="self-check-neutral-icon" className="op-selfcheck-icon" strokeWidth={1.75} aria-hidden />
                  <span className="op-selfcheck-status">
                    {verdict?.kind === 'raw' ? verdict.label : t('artifacts.selfCheck.complete')}
                  </span>
                </>
              ) : (
                <>
                  <CheckCircle2 data-testid="self-check-success-icon" className="op-selfcheck-icon" data-tone="success" strokeWidth={1.75} aria-hidden />
                  <span className="op-selfcheck-status">{t('artifacts.selfCheck.clean')}</span>
                </>
              )}
              <button
                type="button"
                data-testid="self-check-open"
                onClick={focusInWorkspace}
                title={t('artifacts.selfCheck.openArtifact')}
                className="op-selfcheck-name"
              >
                {name}
              </button>
              {/* 收起没有按钮——直接点电脑本身"盖上"（见下方 self-check-lid），这里只留关闭 */}
              <IconButton
                size="sm"
                data-testid="self-check-close"
                label={t('common.actions.close')}
                icon={<X strokeWidth={1.75} />}
                onClick={() => useSelfCheckStore.getState().close()}
              />
            </div>
            {/* 自检列出来的问题原话，最多三条；结论过时后不再摆（说的是旧版本） */}
            {phase === 'done' && !stale && problems.length > 0 && (
              <ul className="op-selfcheck-problems" data-testid="self-check-problems">
                {problems.slice(0, 3).map((line, i) => <li key={i} title={line}>{line}</li>)}
                {problems.length > 3 && <li data-more>{t('artifacts.selfCheck.moreIssues', { count: problems.length - 3 })}</li>}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
