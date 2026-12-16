import { useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import './shared.css'

export function AdvancedOptions({title,children,defaultOpen=false,onToggle}: {
  title:string; children:ReactNode; defaultOpen?:boolean; onToggle?:(open:boolean)=>void
}) {
  const [open,setOpen] = useState(defaultOpen)
  return <details className="rd-advanced" open={open} onToggle={event=>{
    setOpen(event.currentTarget.open)
    onToggle?.(event.currentTarget.open)
  }}>
    <summary><ChevronRight size={15} aria-hidden="true"/>{title}</summary>
    <div className="rd-advanced-content">{children}</div>
  </details>
}
