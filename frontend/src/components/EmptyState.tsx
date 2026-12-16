import type { ReactNode } from 'react'
import { Inbox } from 'lucide-react'
import './shared.css'

export function EmptyState({title,children}: {title:string; children?:ReactNode}) {
  return <div className="rd-empty">
    <Inbox size={22} strokeWidth={1.6} aria-hidden="true"/>
    <strong>{title}</strong>
    {children && <div>{children}</div>}
  </div>
}
