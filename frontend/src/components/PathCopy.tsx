import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import './shared.css'

type PathCopyProps = {path:string; label?:string; iconOnly?:boolean}

export function PathCopy(props:PathCopyProps) {
  return <CopyControl key={props.path} {...props}/>
}

function CopyControl({path,label='复制路径',iconOnly=false}:PathCopyProps) {
  const [status,setStatus] = useState<'idle'|'success'|'error'>('idle')
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    if (status!=='success') return
    const timer = setTimeout(()=>setStatus('idle'),2000)
    return ()=>clearTimeout(timer)
  },[status])
  async function copy() {
    try {
      await navigator.clipboard.writeText(path)
      setStatus('success')
    } catch {
      // Some WebKitGTK versions do not expose navigator.clipboard.
      const node = trigger.current
      if (!node) return
      const field = document.createElement('textarea')
      field.value=path
      field.readOnly=true
      field.style.cssText='position:fixed;opacity:0;pointer-events:none'
      node.parentElement!.append(field)
      field.select()
      try { setStatus(document.execCommand('copy')?'success':'error') }
      catch { setStatus('error') }
      finally { field.remove(); node.focus({preventScroll:true}) }
    }
  }
  const done = status==='success'
  return <span className="rd-path-copy" data-error={status==='error'} title={path}>
    {(!iconOnly || status==='error') && <code title={path}>{path || '—'}</code>}
    {path && <button ref={trigger} type="button" title={done?'已复制':label} aria-label={label+'：'+path}
      onClick={()=>void copy()}>{done?<Check size={15} aria-hidden="true"/>:<Copy size={14} aria-hidden="true"/>}</button>}
    {status!=='idle' && <span role="status" className={done?'sr-only':'warning'}>{done?'已复制':'请手动复制'}</span>}
  </span>
}
