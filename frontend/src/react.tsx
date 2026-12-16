import { lazy, StrictMode, Suspense, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter, Navigate, NavLink, Outlet, Route, Routes } from 'react-router'
import { WindowControls } from './components/WindowControls'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { Activity, Boxes, Copy, Cpu, FileLock2, FolderSearch, Gauge, HardDrive, LayoutGrid, PackageOpen, PanelLeftClose, PanelLeftOpen, RotateCcw, Settings, Sparkles, Trash2 } from 'lucide-react'
import { DesktopContext, ErrorNotice } from './components/ui'
import { Button } from './components/Button'
import { desktop } from './lib/tauri'
import { usePreferences } from './lib/store'
import { StatusBar } from './components/StatusBar'
import { usePythonStream } from './lib/usePythonStream'
import { MemoryPage } from './pages/Memory'
import './react.css'
import './pages/diagnostics.css'

// Open the process view without loading the table engine or block-trace charts.
const FilesPage = lazy(()=>import('./pages/Files').then(m=>({default:m.FilesPage})))
const UnlinkedPage = lazy(()=>import('./pages/Unlinked').then(m=>({default:m.UnlinkedPage})))
const IncidentsPage = lazy(()=>import('./pages/Incidents').then(m=>({default:m.IncidentsPage})))
const AppsPage = lazy(()=>import('./pages/Apps').then(m=>({default:m.AppsPage})))
const SettingsPage = lazy(()=>import('./pages/Settings').then(m=>({default:m.SettingsPage})))
const CapturePage = lazy(()=>import('./pages/Capture').then(m=>({default:m.CapturePage})))

const client = new QueryClient({defaultOptions:{queries:{retry:false, staleTime:1000, refetchOnWindowFocus:false}}})
const groups = [
  {label:'监控', links:[
    ['/monitor/io','进程 I/O 采集',Activity], ['/memory','内存监测',Cpu],
    ['/monitor/incidents','异常回放',RotateCcw],
  ]},
  {label:'清理', links:[
    ['/files','文件清理',FolderSearch], ['/files/python','环境清理',Boxes],
    ['/files/large','大文件',HardDrive], ['/files/duplicates','重复文件',Copy],
    ['/files/ai','AI 资产',Sparkles], ['/files/matrix','空间分布',LayoutGrid],
    ['/files/quota','目录配额',Gauge], ['/files/unlinked','已删除仍占用',FileLock2],
    ['/files/vault','回收站',Trash2],
  ]},
  {label:'应用', links:[['/apps','应用清理',PackageOpen], ['/settings','设置',Settings]]},
] as const

function DesktopLayout() {
  const boot = useQuery({queryKey:['bootstrap'],queryFn:()=>desktop('bootstrap'),staleTime:Infinity})
  const stream = usePythonStream()
  const {theme,setTheme} = usePreferences()
  const [compact] = useState(()=>window.matchMedia('(max-width: 900px)'))
  const [collapsed,setCollapsed] = useState(compact.matches)
  useEffect(()=>{
    const resize = () => setCollapsed(compact.matches)
    compact.addEventListener('change',resize)
    return ()=>compact.removeEventListener('change',resize)
  },[compact])
  const toggleLabel = collapsed?'展开导航':'折叠导航'
  useEffect(()=>{if (boot.data) setTheme(boot.data.theme)},[boot.data,setTheme])
  const context = useMemo(()=>boot.data ? {boot:boot.data} : null,[boot.data])
  return <div className="shell" data-theme={theme} data-collapsed={collapsed}>
    <WindowControls status={<StatusBar/>}>
      <div className="brand" data-tauri-drag-region>
        <span className="mark" aria-hidden><Activity size={21}/></span>
        <span className="brand-name">ReDesk</span>
        <Button type="button" className="nav-toggle" title={toggleLabel} aria-label={toggleLabel} aria-controls="navigation" aria-expanded={!collapsed}
          onClick={()=>setCollapsed(!collapsed)}>{collapsed?<PanelLeftOpen size={17}/>:<PanelLeftClose size={17}/>}</Button>
      </div>
    </WindowControls>
    <aside className="sidebar" id="navigation">
      <nav aria-label="主导航">{groups.map((group)=><div className="nav-group" key={group.label}>
        <div className="nav-group-label">{group.label}</div>
        {group.links.map(([path,title,Icon])=><NavLink end key={path} to={path} title={title} aria-label={title}>
          <Icon size={17} strokeWidth={1.8}/><span>{title}</span>
        </NavLink>)}
      </div>)}</nav>
    </aside>
    <div className="workspace">
      <main><ErrorNotice error={boot.error || stream.error}/>
        {context && stream.data ? <DesktopContext.Provider value={context}>
          <Suspense fallback={<p role="status">正在打开页面…</p>}><Outlet/></Suspense>
        </DesktopContext.Provider>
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
