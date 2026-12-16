import type { ReactNode } from 'react'
import './shared.css'

export type StatusTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info'

export function StatusBadge({tone='neutral',children}: {tone?:StatusTone; children:ReactNode}) {
  return <span className="rd-badge" data-tone={tone}>{children}</span>
}
