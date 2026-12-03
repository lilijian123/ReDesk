import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import type { Fields } from '../lib/contracts'

export default function TraceTerminal({events}: {events:Fields[]}) {
  const host = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal | null>(null)
  useEffect(()=>{
    const view = new Terminal({disableStdin:true, rows:10, convertEol:true, theme:{background:'#10161d',foreground:'#d5e4ef'}})
    view.open(host.current!)
    terminal.current = view
    return ()=>{view.dispose();terminal.current=null}
  },[])
  useEffect(()=>{
    terminal.current?.reset()
    terminal.current?.write(events.length ? events.map((row)=>JSON.stringify(row)).join('\n') : '等待文件调用事件')
  },[events])
  return <div ref={host} aria-label="文件调用日志（只读）"/>
}
