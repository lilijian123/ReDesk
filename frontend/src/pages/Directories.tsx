import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { Confirm, ErrorNotice, Pagination, Panel, useDesktop, useOperation, VirtualRows } from '../components/ui'
import type { GrowthEvent, VaultItem, VaultPreview } from '../lib/contracts'
import { desktop, pickFolder } from '../lib/tauri'
import { formatBytes } from '../lib/format'
import { CopyCommand } from '../components/CopyCommand'

const clock = (stamp:number) => new Date(stamp*1000).toLocaleString()

function GrowthTimeline({events, monitored, busy, preview}: {
  events:GrowthEvent[]; monitored:Set<string>; busy:boolean; preview:(eventId:string,path:string)=>void;
}) {
  return <section aria-label="空间突增时间线" className="stack">
    <p className="muted">记录 60 秒内净增达到 500 MiB 的目录。大小来自文件逻辑字节数；同期写入仅用于关联线索。</p>
    {events.length===0 && <p>暂无空间突增记录。</p>}
    {events.map((event)=><details key={event.id} className="panel">
      <summary>{clock(event.ended_at)} · {event.path} · 净增 {formatBytes(event.growth_bytes)}</summary>
      <p className="muted">{clock(event.started_at)} 至 {clock(event.ended_at)} · {event.duration_seconds.toFixed(1)} 秒</p>
      <h3>主要新增或膨胀文件</h3>
      {event.files.length ? <ul>{event.files.map((file)=><li key={file.path} className="row">
        <span title={file.path}>{file.path}</span>
        <span>{file.change==='new'?'新增':'膨胀'} +{formatBytes(file.growth_bytes)} · 记录时大小 {formatBytes(file.size_bytes)}</span>
        {file.can_recycle && <button disabled={busy||!monitored.has(event.root_id)}
          onClick={()=>preview(event.id,file.path)}>预览回收临时文件</button>}
      </li>)}</ul> : <p className="muted">暂无可展示的文件增量明细。</p>}
      <h3>关联嫌疑进程</h3>
      {event.suspects.length ? <ul>{event.suspects.map((item)=><li key={item.key.join(':')} className="row">
        <Link to={'/memory?pid='+item.key[0]+'&created='+item.key[1]}>{item.name} · PID {item.key[0]}</Link>
        <span>{item.evidence==='trace'?'追踪命中 '+item.path_count+' 个增长文件':'仅同期写入'}</span>
        {item.write_bytes!==null && <span>进程写入增量 {formatBytes(item.write_bytes)}</span>}
      </li>)}</ul> : <p className="muted">没有观测到可关联的进程。</p>}
    </details>)}
  </section>
}

type Plan = {kind:'recycle'; value:VaultPreview} | {kind:'restore'|'purge'; value:VaultItem}

export function DirectoryPanel({mode}: {mode:'quota'|'vault'}) {
  const {boot,state:{directories,memory}} = useDesktop()
  const selected = memory.selected
  const {run,busy,error} = useOperation()
  const [view,setView] = useState<'quota'|'growth'>('quota')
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
  const files = useQuery({queryKey:['directory',root?.id,root?.generation,page],enabled:mode==='quota'&&view==='quota'&&!!root,
    queryFn:()=>desktop('directory_rows',{id:root!.id,offset:page*100,limit:100})})
  const growth = useQuery({queryKey:['directory-growth',directories.growth_latest],enabled:mode==='quota'&&view==='growth',
    queryFn:()=>desktop('directory_growth')})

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
      <div className="row">
        <button aria-pressed={view==='quota'} onClick={()=>setView('quota')}>目录监测</button>
        <button aria-pressed={view==='growth'} onClick={()=>setView('growth')}>空间突增时间线</button>
      </div>
      {view==='growth' ? <>
        <Link className="diag-link" to="/monitor/incidents">在异常回放中查看同期压力</Link>
        <ErrorNotice error={growth.error||growth.data?.error}/>
        {growth.isPending ? <p role="status">正在读取空间突增账本</p> :
          <GrowthTimeline events={growth.data?.events??[]} monitored={new Set(directories.roots.map((item)=>item.id))}
            busy={busy} preview={(event_id,path)=>void run(async()=>setPlan({
              kind:'recycle',value:await desktop('directory_growth_preview',{event_id,path}),
            }))}/>}
      </> : <>
      <p className="muted">递归 inotify 监测，通知覆盖不完整时由后台每 30 秒周期扫描。超过阈值仅提示。</p>
      <div className="row">
        <button disabled={busy} onClick={()=>void run(async()=>{const path=await pickFolder();if(typeof path==='string')setDraft(path)})}>选择监测目录</button>
        <span>{draft}</span><input type="number" min="1" aria-label="阈值 GiB" value={limit} onChange={(event)=>setLimit(Number(event.target.value))}/>
        <button disabled={busy||!draft||limit<=0} onClick={()=>void run(async()=>{
          const value=await desktop('directory_add',{path:draft,limit_bytes:Math.round(limit*1024**3)})
          setRootId(value.id);setDraft('');setPage(0);setPaths([])
        })}>添加监测</button>
      </div>
      {selected?.trace?.permission_denied && <div>
        <p className="warning" role="status">
          ptrace 权限不足，无法跟踪 {selected.name}（PID {selected.key[0]}）的写入路径。
          目录用量和空间突增仍会记录。
        </p>
        {boot.platform==='Linux' && <>
          <p>先检查 Yama 设置。值为 1 时，同用户的非父进程通常也需要目标进程显式授权；不建议关闭全局保护。</p>
          <CopyCommand command="sysctl kernel.yama.ptrace_scope"/>
        </>}
      </div>}
      {directories.roots.map((item)=><div key={item.id} className="row quota-writers">
        <strong>{item.path}</strong>
        {item.over_bytes>0 && <span className="warning">超限 {formatBytes(item.over_bytes)}</span>}
        <span className="muted">活跃写入进程 Top 3（近 60 秒）</span>
        {item.top_writers.length ? item.top_writers.map((writer)=><Link key={writer.key.join(':')}
          to={'/memory?pid='+writer.key[0]+'&created='+writer.key[1]}
          title={'最后写入 '+new Date(writer.last_write_at*1000).toLocaleString()}>
          {writer.name} · PID {writer.key[0]} · {writer.path_count} 条路径
        </Link>) : <span className="muted">{selected?.trace?.permission_denied ? '写入者信息不完整' :
          selected?.trace?.active ? '近 60 秒未追踪到写入' : '暂无写入记录，可在内存监测中开启文件跟踪'}</span>}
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
