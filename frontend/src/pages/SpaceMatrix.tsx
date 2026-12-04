import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Confirm, ErrorNotice, useOperation } from '../components/ui'
import type { MatrixNode, MatrixView, VaultPreview } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'

export function SpaceMatrix({matrix,scope,changeDirectory,running}: {
  matrix?:MatrixView; scope:string; changeDirectory:(relative:string)=>void; running:boolean;
}) {
  const {run,busy,error} = useOperation()
  const exclusions = useQuery({queryKey:['matrix-exclusions'],queryFn:()=>desktop('matrix_exclusions')})
  const [menu,setMenu] = useState<{node:MatrixNode; x:number; y:number} | null>(null)
  const [preview,setPreview] = useState<VaultPreview|null>(null)
  const [message,setMessage] = useState('')
  const firstAction = useRef<HTMLButtonElement>(null)
  useEffect(()=>{if(menu)firstAction.current?.focus()},[menu])
  function choose(kind:'matrix_vault_preview'|'matrix_exclude') {
    if (!matrix || !menu) return
    const target = {scope,relative:matrix.relative,generation:matrix.generation,id:menu.node.id}
    setMenu(null)
    void run(async()=>{
      if (kind==='matrix_vault_preview') setPreview(await desktop(kind,target))
      else {
        await desktop(kind,target)
        await exclusions.refetch()
        setMessage('已加入排除列表，下次扫描时生效。')
      }
    })
  }
  return <div className="stack">
    {matrix ? <>
      <nav className="row" aria-label="矩阵目录层级">
        {matrix.breadcrumbs.map((crumb,index)=>index===matrix.breadcrumbs.length-1
          ? <strong key={crumb.relative} aria-current="location">{crumb.name}</strong>
          : <button key={crumb.relative} onClick={()=>{setMenu(null);changeDirectory(crumb.relative)}}>{crumb.name}</button>)}
      </nav>
      <div className="scan-matrix" aria-label="空间矩阵">{matrix.nodes.map((node,index)=>{
        const modified = node.modified_ns ? new Date(node.modified_ns/1e6).toLocaleString() : '—'
        return <button key={node.id||index} className="scan-ellipsis" disabled={!node.directory&&!node.path}
          title={node.name+' · '+node.count+' 个文件 · '+(node.share*100).toFixed(1)+'% · 最近修改 '+modified}
          style={{flexGrow:Math.max(1,Math.min(50,node.bytes / Math.max(1,matrix.nodes[0]?.bytes)*50))}}
          onClick={()=>{if(node.directory){setMenu(null);changeDirectory(node.relative)}}}
          onContextMenu={(event)=>{
            if (!node.path || busy) return
            event.preventDefault()
            const nodeBox = event.currentTarget.getBoundingClientRect()
            setMenu({node,x:Math.max(0,Math.min(event.clientX||nodeBox.left,window.innerWidth-232)),
              y:Math.max(0,Math.min(event.clientY||nodeBox.bottom,window.innerHeight-104))})
          }}>{node.name} · {formatBytes(node.bytes)}</button>
      })}</div>
    </> : <div className="scan-empty">{running?'正在扫描…':'暂无结果'}</div>}
    {matrix && menu && <div className="matrix-menu" role="menu" aria-label="矩阵节点操作"
      style={{left:menu.x,top:menu.y}}
      onBlur={(event)=>{if(!event.currentTarget.contains(event.relatedTarget))setMenu(null)}}
      onKeyDown={(event)=>{if(event.key==='Escape')setMenu(null)}}>
      <button role="menuitem" ref={firstAction} onClick={()=>choose('matrix_vault_preview')}>移入应用回收站</button>
      <button role="menuitem" onClick={()=>choose('matrix_exclude')}>加入扫描排除列表</button>
    </div>}
    {!!exclusions.data?.length && <details>
      <summary>扫描排除列表（{exclusions.data.length} 项）</summary>
      <ul>{exclusions.data.map((path)=><li key={path} className="row"><span>{path}</span>
        <button disabled={busy} onClick={()=>void run(async()=>{await desktop('matrix_include',{path});await exclusions.refetch()})}>
          移出排除列表
        </button></li>)}</ul>
    </details>}
    <p role="status">{message}</p>
    <ErrorNotice error={(!preview&&error)||exclusions.error}/>
    {preview && <Confirm title="应用回收预览" confirm="确认移入" busy={busy} close={()=>setPreview(null)}
      onConfirm={()=>void run(async()=>{
        const result=await desktop('vault_recycle',{token:preview.token,confirmed:true})
        if(result.error) throw new Error(result.error)
        setPreview(null)
        setMessage(result.message??'已移入应用回收站。重新扫描可更新矩阵。')
      })}>
      <p>同卷回收通常不会立即释放空间。整目录回收包含其中未扫描的排除项。</p>
      <ul className="confirm-list">{preview.files.map((file)=><li key={file.path}>{file.path} · {formatBytes(file.bytes)}</li>)}</ul>
      <ErrorNotice error={error}/>
    </Confirm>}
  </div>
}
