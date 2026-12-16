import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import './shared.css'

type DetailProps = {title:string; onClose:()=>void; children:ReactNode; busy?:boolean}

export function DetailDrawer(props:DetailProps) {
  return <DetailDialog {...props} drawer/>
}

export function DetailDialog({title,onClose,children,busy=false,drawer=false}:DetailProps & {drawer?:boolean}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(()=>{
    const element = ref.current!
    const previous = document.activeElement
    element.showModal()
    return ()=>{
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true})
    }
  },[])
  return <dialog ref={ref} aria-label={title} aria-modal="true" className={'dialog rd-dialog'+(drawer?' rd-drawer':'')}
    onCancel={event=>{if(event.target===event.currentTarget) {event.preventDefault(); if(!busy) onClose()}}}>
    <header className="rd-dialog-heading">
      <h2>{title}</h2>
      <button type="button" aria-label="关闭" title="关闭" disabled={busy} onClick={onClose}>
        <X size={18} aria-hidden="true"/>
      </button>
    </header>
    <div className="rd-dialog-body">{children}</div>
  </dialog>
}
