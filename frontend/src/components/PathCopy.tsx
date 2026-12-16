import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { copyText } from '../lib/clipboard'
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
    setStatus(await copyText(path,trigger.current)?'success':'error')
  }
  const done = status==='success'
  return <span className="rd-path-copy" data-error={status==='error'} title={path}>
    {(!iconOnly || status==='error') && <code title={path}>{path || '—'}</code>}
    {path && <button ref={trigger} type="button" title={done?'已复制':label} aria-label={label+'：'+path}
      onClick={()=>void copy()}>{done?<Check size={15} aria-hidden="true"/>:<Copy size={14} aria-hidden="true"/>}</button>}
    {status!=='idle' && <span role="status" className={done?'sr-only':'warning'}>{done?'已复制':'请手动复制'}</span>}
  </span>
}
