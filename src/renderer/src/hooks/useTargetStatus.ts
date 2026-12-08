import { useState, useEffect } from 'react'
import { TargetAppStatus } from '../types'

export function useTargetStatus(): TargetAppStatus {
  const [status, setStatus] = useState<TargetAppStatus>({ connected: false })

  useEffect(() => {
    const cleanupStatus = window.api.onTargetStatus((newStatus: TargetAppStatus) => {
      setStatus(newStatus)
    })
    const cleanupAppChanged = window.api.onAppChanged((_: string, displayName: string) => {
      setStatus((prev) => ({ ...prev, appName: displayName }))
    })
    return () => {
      cleanupStatus()
      cleanupAppChanged()
    }
  }, [])

  return status
}
