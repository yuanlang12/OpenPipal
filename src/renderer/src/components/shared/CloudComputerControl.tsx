import { useCallback, useEffect, useRef, useState } from 'react'
import { Cloud } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chatStore'
import { useAppStore } from '../../stores/appStore'
import { useFlipBelow } from '../../hooks/useFlipBelow'

/**
 * 输入框底部的云电脑开关（第 2c 段，交互模型 2026-09-28 所有者确认）：
 * - 看见什么：关着是一朵安静的云；点开后按钮变亮，旁边小字是开机中… / 运行中 / 已休眠，团队话题写「团队云电脑」。
 *   没配 key 时点它，弹一句去设置里配。再点一下关掉。
 * - 存什么：开关本身记在这条对话的 config 上（cloudComputer），与思考开关同一处。
 * - 现算什么：机器状态每次显示时向服务商现查，不存——休眠是云端到点自己做的，本地记的随时会过时。
 *
 * 关掉时：对话自己那台马上休眠；团队那台别的话题可能正在用，交给闲置计时（主进程那侧判）。
 * 插件（web-api-shim）没有这组接口，整个开关不显示。
 */

type MachineState = 'none' | 'booting' | 'running' | 'paused' | 'error'

/**
 * 开机中、以及开着但还没机器（第一条消息正在开机）时查得勤一点——开机是这一轮里主进程做的，
 * 界面不知道它哪一刻开始（真机验收时 30 秒一查整段错过了开机中）；其余时候半分钟一次够看出有没有休眠。
 * 没机器时主进程只读一下本地登记就返回，不连服务商。
 */
const POLL_BOOTING_MS = 3_000
const POLL_IDLE_MS = 30_000

export function CloudComputerControl({ className = '' }: { className?: string }) {
  const { t } = useTranslation()
  const conversationConfig = useChatStore(s => s.conversationConfig)
  const conversationId = useChatStore(s => s.activeConversationId)
  const teamId = useChatStore(s => s.activeTeamId)
  const isStreaming = useChatStore(s => s.isStreaming)
  const setCloudComputer = useChatStore(s => s.setConversationCloudComputer)
  const openSettings = useAppStore(s => s.openSettings)
  const [machine, setMachine] = useState<MachineState | null>(null)
  const [errorMessage, setErrorMessage] = useState('')
  const [needsSetup, setNeedsSetup] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const hintRef = useRef<HTMLDivElement>(null)
  const hintBelow = useFlipBelow(hintRef, needsSetup) // 上面放不下就往下弹

  const supported = typeof window.api.cloudComputerStatus === 'function'
  const on = conversationConfig?.cloudComputer === true

  const refresh = useCallback(async () => {
    if (!on || !conversationId || !window.api.cloudComputerStatus) {
      setMachine(null)
      return
    }
    const result = await window.api.cloudComputerStatus(conversationId)
    if (result.ok) setMachine(result.state)
    else {
      setMachine('error')
      setErrorMessage(result.message)
    }
  }, [on, conversationId])

  // 换对话、开关变了、一轮跑完（这一轮可能刚开机或叫醒）都现查一次
  useEffect(() => { void refresh() }, [refresh, isStreaming])

  useEffect(() => {
    if (!on || !conversationId) return
    const fast = machine === 'booting' || machine === 'none'
    const timer = setInterval(() => { void refresh() }, fast ? POLL_BOOTING_MS : POLL_IDLE_MS)
    return () => clearInterval(timer)
  }, [on, conversationId, machine, refresh])

  useEffect(() => {
    if (!needsSetup) return
    const close = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setNeedsSetup(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [needsSetup])

  if (!supported) return null

  const toggle = async (): Promise<void> => {
    if (on) {
      setCloudComputer(false)
      setMachine(null)
      if (conversationId && !teamId) void window.api.sleepCloudComputer?.(conversationId)
      return
    }
    // 点的这一刻现查：key 可能刚在设置页删掉或补上
    const config = await window.api.getCloudComputerConfig?.()
    if (!config?.configured) {
      setNeedsSetup(true)
      return
    }
    setCloudComputer(true)
    // 还没落成对话（欢迎页）就等第一条消息时再开机
    if (!conversationId || !window.api.openCloudComputer) return
    setMachine('booting')
    const result = await window.api.openCloudComputer(conversationId)
    if (result.ok) setMachine(result.state)
    else {
      setMachine('error')
      setErrorMessage(result.message)
    }
  }

  const label = teamId ? t('chat.cloudComputer.teamLabel') : t('chat.cloudComputer.label')
  const stateText = on && machine ? t(`chat.cloudComputer.states.${machine}`) : ''
  const title = on
    ? `${t('chat.cloudComputer.titleOn')}${machine === 'error' && errorMessage ? `\n${errorMessage}` : ''}`
    : t('chat.cloudComputer.titleOff')

  return (
    <div className={`relative shrink-0 ${className}`} ref={rootRef}>
      <button
        onClick={() => { void toggle() }}
        data-testid="cloud-computer-toggle"
        data-on={on ? 'true' : 'false'}
        data-machine={machine ?? ''}
        title={title}
        aria-label={title}
        aria-pressed={on}
        className={`flex items-center justify-center gap-1 h-8 rounded-lg text-sw-sm transition-colors ${
          on
            ? 'px-2 text-brand-600 dark:text-brand-400 bg-brand-50 dark:bg-brand-900/20 hover:bg-brand-100 dark:hover:bg-brand-900/30'
            : 'w-8 text-surface-400 hover:text-surface-600 hover:bg-surface-100'
        }`}
      >
        <Cloud className="w-4 h-4 shrink-0" />
        {on && <span className="whitespace-nowrap">{label}</span>}
        {stateText && (
          <span
            data-testid="cloud-computer-state"
            className={`whitespace-nowrap text-sw-xs ${machine === 'error' ? 'text-rose-500' : 'text-brand-500/70 dark:text-brand-400/70'}`}
          >
            · {stateText}
          </span>
        )}
      </button>

      {needsSetup && (
        <div
          data-testid="cloud-computer-setup-hint"
          // 同 PermissionTierControl：向上弹的浮层要让祖先抬高层叠顺序
          data-floating-open
          ref={hintRef}
          className={`absolute left-0 w-[min(15rem,calc(100vw-2rem))] op-menu px-3 py-2.5 z-50 animate-fade-in ${hintBelow ? 'top-full mt-1' : 'bottom-full mb-1'}`}
        >
          <div className="text-sw-sm text-surface-700">{t('chat.cloudComputer.notConfigured')}</div>
          <div className="text-sw-xs text-surface-400 mt-0.5 leading-snug">{t('chat.cloudComputer.notConfiguredHint')}</div>
          <button
            data-testid="cloud-computer-go-settings"
            onClick={() => { setNeedsSetup(false); openSettings('cloudComputer') }}
            className="mt-2 px-2.5 py-1 text-sw-sm font-medium rounded-md bg-brand-500 text-ink-on-accent hover:bg-brand-600 transition-colors"
          >
            {t('chat.cloudComputer.goSettings')}
          </button>
        </div>
      )}
    </div>
  )
}
