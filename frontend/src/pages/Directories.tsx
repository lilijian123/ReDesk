import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { Confirm, ErrorNotice, Pagination, Panel, useDesktop, useOperation, VirtualRows } from '../components/ui'
import type { VaultItem, VaultPreview } from '../lib/contracts'
import { desktop, pickFolder } from '../lib/tauri'
import { formatBytes } from '../lib/format'

type Plan = {kind:'recycle'; value:VaultPreview} | {kind:'restore'|'purge'; value:VaultItem}

export function DirectoryPanel({mode}: {mode:'quota'|'vault'}) {
  const {state:{directories}} = useDesktop()
  const {run,busy,error} = useOperation()
  const [draft,setDraft] = useState('')
  const [limit,setLimit] = useState(10)
  const [rootId,setRootId] = useState('')
  const [page,setPage] = useState(0)
  const [paths,setPaths] = useState<string[]>([])
  const [plan,setPlan] = useState<Plan|null>(null)
  const [confirmation,setConfirmation] = useState('')
  const [destination,setDestination] = useState('')
  const [message,setMessage] = useState('')
  const root = directories.roots.find((item)=>item.id===rootId)??directories.roots[0]
  const files = useQuery({queryKey:['directory',root?.id,root?.generation,page],enabled:mode==='quota'&&!!root,
    queryFn:()=>desktop('directory_rows',{id:root!.id,offset:page*100,limit:100})})

  async function execute() {
    if (!plan) return
    if (plan.kind==='recycle') {
      const result=await desktop('vault_recycle',{token:plan.value.token,confirmed:true})
      if(result.error) throw new Error(result.error)
      setPaths([]);setMessage(result.message??'已处理应用回收')
    } else if (plan.kind==='restore') {
      await desktop('vault_restore',{id:plan.value.id,destination,confirmed:true})
      setMessage('已执行恢复')
    } else {
      await desktop('vault_purge',{ids:[plan.value.id],confirmed:true,confirmation})
      setMessage('已执行永久删除')
    }
    setPlan(null)
  }
  return <Panel title={mode==='quota'?'目录配额':'应用回收站'}>
    {mode==='quota' ? <>
      <p className="muted">递归 inotify 监测，通知覆盖不完整时由后台每 30 秒周期扫描。超过阈值仅提示。</p>
      <div className="row">
        <button disabled={busy} onClick={()=>void run(async()=>{const path=await pickFolder();if(typeof path==='string')setDraft(path)})}>选择监测目录</button>
        <span>{draft}</span><input type="number" min="1" aria-label="阈值 GiB" value={limit} onChange={(event)=>setLimit(Number(event.target.value))}/>
        <button disabled={busy||!draft||limit<=0} onClick={()=>void run(async()=>{
          const value=await desktop('directory_add',{path:draft,limit_bytes:Math.round(limit*1024**3)})
          setRootId(value.id);setDraft('');setPage(0);setPaths([])
        })}>添加监测</button>
      </div>
      {directories.roots.map((item)=><div key={item.id} className="row quota-writers">
        <strong>{item.path}</strong>
        {item.over_bytes>0 && <span className="warning">超限 {formatBytes(item.over_bytes)}</span>}
        <span className="muted">活跃写入进程 Top 3（近 60 秒）</span>
        {item.top_writers.length ? item.top_writers.map((writer)=><Link key={writer.key.join(':')}
          to={'/memory?pid='+writer.key[0]+'&created='+writer.key[1]}
          title={'最后写入 '+new Date(writer.last_write_at*1000).toLocaleString()}>
          {writer.name} · PID {writer.key[0]} · {writer.path_count} 条路径
        </Link>) : <span className="muted">暂无已追踪写入</span>}
      </div>)}
      {root && <>
        <div className="row">
          <select aria-label="监测目录" value={root.id} onChange={(event)=>{setRootId(event.target.value);setPage(0);setPaths([])}}>
            {directories.roots.map((item)=><option key={item.id} value={item.id}>{item.path}</option>)}
          </select>
          <button disabled={busy} onClick={()=>void run(async()=>{await desktop('directory_remove',{id:root.id});setPaths([]);setPage(0)})}>移除监测</button>
        </div>
        <p>{root.status} · {formatBytes(root.bytes)} / {formatBytes(root.limit_bytes)}{root.over_bytes>0?' · 超限 '+formatBytes(root.over_bytes):''}</p>
        <ErrorNotice error={files.error}/>
        <VirtualRows label="配额目录文件" rows={files.data?.rows??[]} render={(row)=><div className="row">
          <label className="truncate"><input type="checkbox" disabled={row.readonly} checked={paths.includes(row.path)} onChange={()=>
            setPaths(paths.includes(row.path)?paths.filter((path)=>path!==row.path):[...paths,row.path])}/> {row.path}</label><span>{formatBytes(row.bytes)}</span></div>}/>
        <Pagination result={files.data} page={page} change={setPage}/>
        <button disabled={busy||!paths.length} onClick={()=>void run(async()=>setPlan({kind:'recycle',value:await desktop('vault_preview',{paths,source:'quota'})}))}>预览移入应用回收站</button>
      </>}
    </> : <>
      <p className="muted">同分区回收通常不会立即释放空间。恢复需核对目标，永久删除需单独确认。</p>
      <VirtualRows label="应用回收记录" rows={directories.vault} render={(item)=><div className="row justify-between">
        <span className="truncate max-w-[46%]" title={item.original}>{item.original} · {formatBytes(item.bytes)}</span><span>{item.status}</span>
        <div className="row"><button disabled={item.status!=='vaulted'||busy} onClick={()=>{setDestination(item.original);setPlan({kind:'restore',value:item})}}>恢复</button>
          <button className="danger" disabled={item.status!=='vaulted'||busy} onClick={()=>{setConfirmation('');setPlan({kind:'purge',value:item})}}>预览永久删除</button></div></div>}/>
    </>}
    <ErrorNotice error={!plan&&error}/><p role="status">{message}</p>
    {plan && <Confirm title={plan.kind==='purge'?'永久删除确认':plan.kind==='restore'?'恢复项目确认':'应用回收预览'}
      confirm={plan.kind==='purge'?'永久删除':plan.kind==='restore'?'确认恢复':'确认移入'} close={()=>setPlan(null)} busy={busy} danger={plan.kind==='purge'} required={plan.kind!=='purge'}
      confirmDisabled={plan.kind==='purge'&&confirmation!=='删除'} onConfirm={()=>void run(execute)}>
      {plan.kind==='recycle' ? <ul className="confirm-list">{plan.value.files.map((file)=><li key={file.path}>{file.path} · {formatBytes(file.bytes)}</li>)}</ul> : <p>{plan.value.original}</p>}
      {plan.kind==='purge' && <div className="stack">
        <p className="warning">删除后无法恢复。</p>
        <label>输入「删除」以确认 <input aria-label="永久删除确认文字" value={confirmation} onChange={(event)=>setConfirmation(event.target.value)}/></label>
      </div>}
      {plan.kind==='restore' && <label>恢复目标 <input value={destination} onChange={(event)=>setDestination(event.target.value)}/></label>}
      <ErrorNotice error={error}/>
    </Confirm>}
  </Panel>
}
