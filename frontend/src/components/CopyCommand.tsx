import { useRef, useState } from 'react'
import { copyText } from '../lib/clipboard'

export function CopyCommand({command}: {command:string}) {
  const [status,setStatus] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)

  async function copy() {
    setStatus(await copyText(command,trigger.current)?'已复制':'无法访问剪贴板，请手动复制')
  }

  return <span className="row command-copy">
    <code>{command}</code>
    <button ref={trigger} type="button" aria-label={'复制命令：'+command} onClick={()=>void copy()}>复制命令</button>
    {status && <span role="status">{status}</span>}
  </span>
}
