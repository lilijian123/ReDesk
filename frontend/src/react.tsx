import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter, Navigate, NavLink, Outlet, Route, Routes, useLocation } from 'react-router'
import { WindowControls } from './components/WindowControls'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { Activity, Archive, Boxes, ChevronDown, Cpu, FileLock2, FolderSearch, HardDrive, Layers2, PackageOpen, PanelLeftClose, PanelLeftOpen, RotateCcw, Settings, ShieldCheck, Sparkles, Trash2 } from 'lucide-react'
import { DesktopContext, ErrorNotice, useOperation } from './components/ui'
import { Button } from './components/Button'
import { desktop } from './lib/tauri'
import { usePreferences, useTasks, type BackgroundTask } from './lib/store'
import { formatBytes } from './lib/format'
import { usePythonStream } from './lib/usePythonStream'
import { MemoryPage } from './pages/Memory'
import { pressureLabel } from './pages/PressurePanel'
import { FilesPage } from './pages/Files'
import { UnlinkedPage } from './pages/Unlinked'
import { IncidentsPage } from './pages/Incidents'
import { AppsPage } from './pages/Apps'
import { SettingsPage } from './pages/Settings'
import { CapturePage } from './pages/Capture'
import './react.css'
import './pages/diagnostics.css'

const client = new QueryClient({defaultOptions:{queries:{retry:false, staleTime:1000, refetchOnWindowFocus:false}}})
const groups = [
  {label:'监控', links:[
    ['/monitor/io','进程 I/O 采集',Activity], ['/memory','内存监测',Cpu],
    ['/monitor/incidents','异常回放',RotateCcw],
  ]},
  {label:'清理', links:[
    ['/files','文件清理',FolderSearch], ['/files/python','环境清理',Boxes],
    ['/files/large','大文件',HardDrive], ['/files/duplicates','重复文件',Layers2],
    ['/files/ai','AI 资产',Sparkles], ['/files/matrix','空间分布',Layers2],
    ['/files/quota','目录配额',HardDrive], ['/files/unlinked','已删除仍占用',FileLock2],
    ['/files/vault','回收站',Trash2],
  ]},
  {label:'应用', links:[['/apps','应用清理',PackageOpen], ['/settings','设置',Settings]]},
] as const

function StatusBar({bytes, captureAuthorized}: {bytes:number; captureAuthorized:boolean}) {
  const {pathname} = useLocation()
  const tasks = useTasks((state)=>state.tasks)
  const [expanded,setExpanded] = useState(false)
  const restore = useOperation()
  const current = groups.map((group)=>group.links.find(([path])=>path===pathname)).find(Boolean)
  return <header className="status-bar">
    <span className="current-page">{current?.[1] ?? 'ReDesk'}</span>
    <div className="status-items">
      <span className="status-item" title="桌面以普通用户运行，块采集和卸载按需授权"><ShieldCheck size={16}/>{captureAuthorized?'采集已授权':'按需授权'}</span>
      <NavLink to="/files/vault" className="status-item"><Archive size={16}/>应用回收站 <strong>{formatBytes(bytes)}</strong></NavLink>
      <div className="task-popover">
        <Button type="button" aria-expanded={expanded} aria-controls="task-list" onClick={()=>setExpanded(!expanded)}>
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
  </header>
}

function DesktopLayout() {
  const boot = useQuery({queryKey:['bootstrap'],queryFn:()=>desktop('bootstrap'),staleTime:Infinity})
  const stream = usePythonStream()
  const {theme,setTheme} = usePreferences()
  const [collapsed,setCollapsed] = useState(false)
  const setTasks = useTasks((state)=>state.setTasks)
  useEffect(()=>{if (boot.data) setTheme(boot.data.theme)},[boot.data,setTheme])
  useEffect(()=>{
    const state = stream.data
    if (!state) return
    const tasks: BackgroundTask[] = []
    if (state.demo.running)
      tasks.push({id:'demo',label:'体验演示',path:'/settings',
        detail:typeof state.demo.log_bytes==='number'?'日志 '+formatBytes(state.demo.log_bytes):'运行中'})
    for (const session of state.long_trace.sessions) {
      if (['starting','running','stopping'].includes(session.status))
        tasks.push({id:session.id,label:'块 I/O 采集',path:'/monitor/io',detail:'PID '+session.pid+' · '+formatBytes(session.bytes_written)})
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
    setTasks(tasks)
  },[stream.data,setTasks])
  const vaultBytes = stream.data?.directories.vault.reduce((total,item)=>item.status==='vaulted'?total+item.bytes:total,0) ?? 0
  const captureAuthorized = stream.data?.long_trace.sessions.some((session)=>session.status==='running') ?? false
  return <div className="shell" data-theme={theme} data-collapsed={collapsed}>
    <WindowControls/>
    <aside className="sidebar">
      <div className="brand">
        <span className="mark" aria-hidden><Activity size={21}/></span>
        <span className="brand-name">ReDesk</span>
        <Button type="button" className="nav-toggle" aria-label={collapsed?'展开导航':'折叠导航'} aria-expanded={!collapsed}
          onClick={()=>setCollapsed(!collapsed)}>{collapsed?<PanelLeftOpen size={17}/>:<PanelLeftClose size={17}/>}</Button>
      </div>
      <nav aria-label="主导航">{groups.map((group)=><div className="nav-group" key={group.label}>
        <div className="nav-group-label">{group.label}</div>
        {group.links.map(([path,title,Icon])=><NavLink end key={path} to={path} title={title} aria-label={title}>
          <Icon size={17} strokeWidth={1.8}/><span>{title}</span>
        </NavLink>)}
      </div>)}</nav>
    </aside>
    <div className="workspace">
      <StatusBar bytes={vaultBytes} captureAuthorized={captureAuthorized}/>
      <main><ErrorNotice error={boot.error || stream.error}/>
        {boot.data && stream.data ? <DesktopContext.Provider value={{boot:boot.data,state:stream.data}}><Outlet/></DesktopContext.Provider>
          : !boot.error && !stream.error && <p role="status">正在连接桌面服务…</p>}
      </main>
    </div>
  </div>
}

function App() {
  return <Routes><Route element={<DesktopLayout/>}>
    <Route index element={<Navigate replace to="/memory"/>}/>
    <Route path="monitor"><Route path="io" element={<CapturePage/>}/></Route>
    <Route path="memory" element={<MemoryPage/>}/>
    <Route path="monitor/incidents" element={<IncidentsPage/>}/>
    <Route path="files/unlinked" element={<UnlinkedPage/>}/>
    <Route path="files/:tool?" element={<FilesPage/>}/>
    <Route path="apps" element={<AppsPage/>}/>
    <Route path="settings" element={<SettingsPage/>}/>
    <Route path="*" element={<Navigate replace to="/memory"/>}/>
  </Route></Routes>
}

createRoot(document.getElementById('root')!).render(<StrictMode><QueryClientProvider client={client}>
  <HashRouter><App/></HashRouter>
</QueryClientProvider></StrictMode>)
