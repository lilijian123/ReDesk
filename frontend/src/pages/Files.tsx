import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useParams } from 'react-router'
import { Panel, ErrorNotice, useDesktop, useOperation, VirtualRows, Pagination } from '../components/ui'
import type { Workspace } from '../lib/contracts'
import { desktop, pickFolder } from '../lib/tauri'
import { formatBytes } from '../lib/format'
import './cleanup.css'
import { PythonEnvironments } from './PythonEnvironments'

export function FilesPage() {
  const { tool } = useParams()
  if (tool === 'python') return <PythonEnvironments/>
  return <FileScan key={tool} tool={tool}/>
}

function FileScan({tool}: {tool?:string}) {
  const workspace: Workspace = tool === 'large' || tool === 'matrix' || tool === 'duplicates' ? tool : 'cleanup'
  const { boot, state } = useDesktop()
  const scan = state.files.workspaces[workspace]
  const { run, busy, error } = useOperation()
  const [roots, setRoots] = useState<string[]>(boot.home ? [boot.home] : [])
  const [page, setPage] = useState(0)
  const results = useQuery({
    queryKey: ['scan-results', workspace, scan.generation, scan.busy, scan.duplicates.job, scan.duplicates.busy, page],
    queryFn: () => desktop('file_rows', {workspace, tool:workspace,offset:page*100,category:tool==='ai'?'ai':''}),
    enabled: workspace !== 'matrix' && !scan.duplicates.busy && !scan.busy && scan.generation > 0,
  })
  const matrix = useQuery({
    queryKey: ['space', scan.generation, scan.busy],
    queryFn: () => desktop('matrix', {workspace,relative:''}),
    enabled: workspace === 'matrix' && !scan.busy && scan.generation > 0,
  })
  return <>
    <h1>{workspace === 'large' ? '大文件' : workspace === 'matrix' ? '空间分布' : workspace==='duplicates' ? '重复文件' : tool==='ai' ? 'AI 资产' : '分类清理'}</h1>
    <Panel title="扫描范围">
      <div className="row">
        <button disabled={busy||scan.busy} onClick={()=>void run(async()=>{
          const path = await pickFolder()
          if (typeof path === 'string') setRoots([...new Set([...roots,path])])
        })}>添加文件夹</button>
        <button disabled={busy||scan.busy||!roots.length} onClick={()=>void run(async()=>{
          setPage(0)
          await desktop('scan',{workspace,roots,kind:'folder',minimum:workspace==='large'?50*1024**2:0})
        })}>开始扫描</button>
        {scan.busy&&<button onClick={()=>void run(async()=>{await desktop('scan_cancel',{workspace})})}>取消扫描</button>}
      </div>
      <ul>{roots.map(path=><li key={path}>{path} <button disabled={scan.busy} onClick={()=>setRoots(roots.filter(root=>root!==path))}>移除</button></li>)}</ul>
      <p role="status">{scan.duplicates.message||scan.status} · {scan.progress?.done??0} 个文件</p>
      <ErrorNotice error={error||results.error||matrix.error}/>
    </Panel>
    <Panel title="扫描结果">
      {workspace==='duplicates'&&scan.generation>0&&<button disabled={scan.busy||scan.duplicates.busy}
        onClick={()=>void run(async()=>{await desktop('duplicates',{workspace,minimum:512000})})}>查找重复文件</button>}
      {scan.duplicates.busy&&<button onClick={()=>void run(async()=>{await desktop('duplicates_cancel',{workspace})})}>取消查重</button>}
      {workspace==='matrix'
        ? <ul>{matrix.data?.nodes.map(node=><li key={node.relative}>{node.name} · {formatBytes(node.bytes)}</li>)}</ul>
        : <><VirtualRows rows={results.data?.rows??[]} label="文件列表"
            render={row=><div className="row"><span>{row.path}</span><span>{formatBytes(row.bytes)}</span></div>}/>
            <Pagination page={page} change={setPage} result={results.data}/></>}
    </Panel>
  </>
}
