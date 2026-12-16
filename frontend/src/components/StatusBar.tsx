import { useEffect, useRef, useState } from 'react'
import { NavLink } from 'react-router'
import { skipToken, useQuery } from '@tanstack/react-query'
import { Archive, ChevronDown, ShieldCheck } from 'lucide-react'
import type { BackgroundTask } from '../lib/store'
import type { DesktopState } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'
import { pressureLabel } from '../pages/PressurePanel'
import { ErrorNotice, useOperation } from './ui'
import { Button } from './Button'

function statusSummary(state:DesktopState) {
  const tasks: BackgroundTask[] = []
  if (state.demo.running)
    tasks.push({id:'demo',label:'体验演示',path:'/settings',
      detail:typeof state.demo.log_bytes==='number'?'日志 '+formatBytes(state.demo.log_bytes):'运行中'})
  for (const session of state.long_trace.sessions) {
    if (['starting','running','stopping'].includes(session.status))
      tasks.push({id:session.id,label:'块 I/O 采集',path:'/monitor/io',detail:(session.pid==null?'整设备':'PID '+session.pid)+' · '+formatBytes(session.bytes_written)})
    if (session.export.status==='running')
      tasks.push({id:session.id+'/export',label:'MQSim 转换',path:'/monitor/io',detail:formatBytes(session.export.processed_bytes)})
  }
  for (const [tool,file] of Object.entries(state.files.workspaces)) {
    if (file.busy || file.duplicates.busy)
      tasks.push({id:tool,label:file.busy?'文件扫描':'重复文件查找',path:tool==='cleanup'?'/files':'/files/'+tool,
        detail:file.busy?file.status:(file.duplicates.message ?? '正在查重')})
  }
  if (state.python_environments.busy)
    tasks.push({id:'python',label:'环境扫描',path:'/files/python',detail:state.python_environments.files_seen+' 条路径'})
  if (state.apps.busy || state.dependencies.busy)
    tasks.push({id:'apps',label:'应用清理',path:'/apps',detail:state.dependencies.stage || state.apps.stage})
  const protection = state.control.pressure_guard?.active
  if (protection)
    tasks.push({id:'pressure-guard',label:pressureLabel(protection.kind),path:'/memory#pressure-guard',
      detail:protection.name+' · PID '+protection.key[0]})
  const bytes = state.directories.vault.reduce((total,item)=>item.status==='vaulted'?total+item.bytes:total,0)
  const capturing = state.long_trace.sessions.some(session=>session.status==='running')
  return {tasks, bytes, capturing}
}

export function StatusBar() {
  const {data} = useQuery({queryKey:['desktop-state'],queryFn:skipToken,select:statusSummary})
  const {tasks,bytes,capturing} = data ?? {tasks:[],bytes:0,capturing:false}
  const [expanded,setExpanded] = useState(false)
  const restore = useOperation()
  const popover = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    if (!expanded) return
    function closeOutside(event:Event) {
      if (!popover.current?.contains(event.target as Node)) setExpanded(false)
    }
    function closeOnEsc(event:KeyboardEvent) {
      if (event.key!=='Escape') return
      setExpanded(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown',closeOutside)
    document.addEventListener('focusin',closeOutside)
    document.addEventListener('keydown',closeOnEsc)
    return ()=>{
      document.removeEventListener('pointerdown',closeOutside)
      document.removeEventListener('focusin',closeOutside)
      document.removeEventListener('keydown',closeOnEsc)
    }
  },[expanded])
  return <div className="status-items" role="group" aria-label="后台状态">
    <span className="status-item" title="桌面以普通用户运行，块采集和卸载按需授权"><ShieldCheck size={16}/>{capturing?'采集中':'按需授权'}</span>
    <NavLink to="/files/vault" className="status-item"><Archive size={16}/>应用回收站 <strong>{formatBytes(bytes)}</strong></NavLink>
    <div ref={popover} className="task-popover">
      <Button ref={trigger} type="button" aria-expanded={expanded} aria-controls={expanded?"task-list":undefined} onClick={()=>setExpanded(!expanded)}>
        <span className={tasks.length?'task-dot active':'task-dot'}/><span>任务 <strong>{tasks.length}</strong></span><ChevronDown size={15}/>
      </Button>
      {expanded && <div className="task-list" id="task-list">
        <strong>后台任务</strong>
        {tasks.length ? <ul>{tasks.map((task)=><li key={task.id}>
          <NavLink to={task.path} onClick={()=>setExpanded(false)}>{task.label}</NavLink>
          <span>{task.detail}</span>
          {task.id==='pressure-guard' && <button disabled={restore.busy}
            onClick={()=>void restore.run(async()=>{await desktop('pressure_guard_restore')})}>一键恢复</button>}
        </li>)}</ul> : <p className="muted">暂无运行中的任务</p>}
        <ErrorNotice error={restore.error}/>
      </div>}
    </div>
  </div>
}
