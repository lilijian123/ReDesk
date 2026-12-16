import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Info } from 'lucide-react'
import './shared.css'

export function InfoTip({label,children}: {label:string; children:ReactNode}) {
  const id = useId()
  const host = useRef<HTMLSpanElement>(null)
  const tip = useRef<HTMLSpanElement>(null)
  const [mode,setMode] = useState<'hover'|'focus'|'pinned'|null>(null)
  const open = mode!==null
  useLayoutEffect(()=>{
    if (!open) return
    const anchor = host.current!
    const node = tip.current!
    const place = ()=>{
      const rect = anchor.getBoundingClientRect()
      const x = rect.left+(rect.width-node.offsetWidth)/2
      const top = rect.bottom+6+node.offsetHeight<window.innerHeight ? rect.bottom+6 : rect.top-node.offsetHeight-6
      node.style.left = Math.max(8,Math.min(x,window.innerWidth-node.offsetWidth-8))+'px'
      node.style.top = Math.max(8,Math.min(top,window.innerHeight-node.offsetHeight-8))+'px'
    }
    const outside = (event:PointerEvent)=>{if (!anchor.contains(event.target as Node)) setMode(null)}
    const escape = (event:KeyboardEvent)=>{
      if (event.key==='Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMode(null)
      }
    }
    place()
    window.addEventListener('resize',place)
    window.addEventListener('scroll',place,true)
    document.addEventListener('pointerdown',outside,true)
    document.addEventListener('keydown',escape,true)
    return ()=>{
      window.removeEventListener('resize',place)
      window.removeEventListener('scroll',place,true)
      document.removeEventListener('pointerdown',outside,true)
      document.removeEventListener('keydown',escape,true)
    }
  },[open])
  return <span className="rd-info-tip" ref={host}
    onPointerEnter={e=>{if(e.pointerType!=='touch') setMode(current=>current??'hover')}}
    onPointerLeave={()=>setMode(current=>current==='hover'?null:current)}>
    <button type="button" aria-label={label} aria-expanded={open} aria-describedby={open?id:undefined}
      onFocus={()=>setMode(current=>current??'focus')} onBlur={()=>setMode(null)}
      onClick={()=>setMode(current=>current==='pinned'?null:'pinned')}>
      <Info size={15} aria-hidden="true"/>
    </button>
    {open && <span ref={tip} id={id} role="tooltip" className="rd-tip-content">{children}</span>}
  </span>
}
