import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { saveRemoteToken } from '../web-api-shim'

/**
 * 远程访问页的门口：交口令换会话令牌（main/remote-access.ts），存进本页，再整页重开进 App。
 * 先问一句 /health：这个地址要是本机端口（没开远程访问），就直说，不让人对着它一遍遍输口令。
 */
export function RemoteSignIn(): JSX.Element {
  const { t } = useTranslation()
  const [passcode, setPasscode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [available, setAvailable] = useState<boolean | null>(null)

  useEffect(() => {
    fetch('/health')
      .then(res => res.json())
      .then((data: { remote?: boolean }) => setAvailable(data?.remote === true))
      .catch(() => setAvailable(false))
  }, [])

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!passcode.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/remote/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode })
      })
      const data = await res.json().catch(() => ({})) as { token?: string; retryAfterMs?: number }
      if (res.ok && data.token) {
        saveRemoteToken(data.token)
        window.location.reload()
        return
      }
      setError(res.status === 429
        ? t('runtimeChrome.remoteSignIn.locked', { seconds: Math.max(1, Math.ceil((data.retryAfterMs ?? 1000) / 1000)) })
        : t('runtimeChrome.remoteSignIn.wrong'))
    } catch {
      setError(t('runtimeChrome.remoteSignIn.unreachable'))
    }
    setBusy(false)
  }

  return (
    <div className="h-screen flex items-center justify-center bg-surface-50 p-4" data-testid="remote-sign-in">
      <form onSubmit={submit} className="w-full max-w-[360px] rounded-2xl border border-surface-200 bg-surface-0 p-6 shadow-sm">
        <h1 className="text-sw-xl font-semibold text-surface-800">{t('runtimeChrome.remoteSignIn.title')}</h1>
        {available === false ? (
          <p className="mt-3 text-sw-sm text-surface-500" data-testid="remote-sign-in-unavailable">{t('runtimeChrome.remoteSignIn.notRemote')}</p>
        ) : (
          <>
            <p className="mt-2 text-sw-sm text-surface-500">{t('runtimeChrome.remoteSignIn.hint')}</p>
            <input
              value={passcode}
              onChange={event => setPasscode(event.target.value)}
              autoFocus
              autoComplete="current-password"
              autoCapitalize="characters"
              spellCheck={false}
              type="password"
              placeholder={t('runtimeChrome.remoteSignIn.placeholder')}
              data-testid="remote-sign-in-passcode"
              className="mt-4 w-full rounded-lg border border-surface-200 bg-surface-0 px-3 py-2 text-sw-base text-surface-800 outline-none focus:border-brand-400"
            />
            {error && <p className="mt-2 text-sw-sm text-red-600 dark:text-red-400" data-testid="remote-sign-in-error">{error}</p>}
            <button
              type="submit"
              disabled={busy || !passcode.trim() || available !== true}
              data-testid="remote-sign-in-submit"
              className="mt-4 w-full rounded-lg bg-brand-600 py-2 text-sw-base font-medium text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
            >
              {busy ? t('runtimeChrome.remoteSignIn.checking') : t('runtimeChrome.remoteSignIn.submit')}
            </button>
          </>
        )}
      </form>
    </div>
  )
}
