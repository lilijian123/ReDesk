import { useRef, useState } from 'react'

export function CopyCommand({command}: {command:string}) {
  const [status,setStatus] = useState('')
  const source = useRef<HTMLSpanElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  function copyLegacy() {
    const field = document.createElement('textarea')
    field.value = command
    field.readOnly = true
    field.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
    source.current?.append(field)
    field.select()
    try {
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      field.remove()
      trigger.current?.focus()
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(command)
      setStatus('已复制')
    } catch {
      setStatus(copyLegacy()?'已复制':'无法访问剪贴板，请手动复制')
    }
  }

  return <span ref={source} className="row command-copy">
    <code>{command}</code>
    <button ref={trigger} type="button" aria-label={'复制命令：'+command} onClick={()=>void copy()}>复制命令</button>
    {status && <span role="status">{status}</span>}
  </span>
}
