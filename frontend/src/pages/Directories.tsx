import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, FolderOpen } from 'lucide-react'
import { Confirm, ErrorNotice, Pagination, useDesktopSelection, useOperation, VirtualRows } from '../components/ui'
import { AdvancedOptions } from '../components/AdvancedOptions'
import { CopyCommand } from '../components/CopyCommand'
import { DetailDrawer } from '../components/DetailDrawer'
import { EmptyState } from '../components/EmptyState'
import { InfoTip } from '../components/InfoTip'
import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import type { GrowthEvent, Root, VaultItem, VaultPreview } from '../lib/contracts'
import { desktop, pickFolder } from '../lib/tauri'
import { formatBytes } from '../lib/format'
import { FileRisk, VaultPreviewDetails } from './VaultPreviewDetails'
import './cleanup-insights.css'

const clock = (stamp:number) => new Date(stamp*1000).toLocaleString()

function GrowthTimeline({events, monitored, busy, preview}: {
  events:GrowthEvent[]; monitored:Set<string>; busy:boolean; preview:(eventId:string,path:string)=>void;
}) {
  return <section aria-label="空间突增时间线" className="stack quota-growth">
    <div className="row">
      <StatusBadge tone="info">60 秒内净增 ≥ 500 MiB</StatusBadge>
      <InfoTip label="空间突增依据">按文件逻辑大小计算。路径追踪命中可关联增长文件；同期进程写入量本身不能证明写入了该目录。</InfoTip>
      <Link className="diag-link" to="/monitor/incidents">查看同期压力</Link>
    </div>
    {events.length===0 && <EmptyState title="暂无空间突增记录"/>}
    {events.map(event=><details key={event.id}>
      <summary>
        <ChevronRight size={16} aria-hidden className="insight-chevron"/>
        <span className="muted">{clock(event.ended_at)}</span>
        <span className="truncate" title={event.path}>{event.path}</span>
        <StatusBadge tone="warning">+{formatBytes(event.growth_bytes)}</StatusBadge>
      </summary>
      <div className="stack">
        <PathCopy path={event.path}/>
        <p className="muted">{clock(event.started_at)} 至 {clock(event.ended_at)} · {event.duration_seconds.toFixed(1)} 秒</p>
        <h3>主要增长文件</h3>
        {event.files.length ? <ul>{event.files.map(file=><li key={file.path} className="row">
          <PathCopy path={file.path}/>
          <span>{file.change==='new'?'新增':'膨胀'} +{formatBytes(file.growth_bytes)} · 记录时 {formatBytes(file.size_bytes)}</span>
          {file.can_recycle && <button disabled={busy||!monitored.has(event.root_id)}
            onClick={()=>preview(event.id,file.path)}>预览回收临时文件</button>}
        </li>)}</ul> : <p className="muted">暂无可展示的文件增量明细。</p>}
        <h3>关联进程</h3>
        {event.suspects.length ? <ul>{event.suspects.map(item=><li key={item.key.join(':')} className="row">
          <Link className="diag-link" to={'/memory?pid='+item.key[0]+'&created='+item.key[1]}>{item.name} · PID {item.key[0]}</Link>
          {item.evidence==='trace'?<StatusBadge tone="info">追踪命中 {item.path_count} 个增长文件</StatusBadge>:
            <StatusBadge>仅同期写入</StatusBadge>}
          {item.write_bytes!==null && <span>进程写入增量 {formatBytes(item.write_bytes)}</span>}
        </li>)}</ul> : <p className="muted">没有观测到可关联的进程。</p>}
      </div>
    </details>)}
  </section>
}

function QuotaUsage({root}: {root:Root}) {
  const usage = root.bytes!=null && root.limit_bytes>0 ? 100*root.bytes/root.limit_bytes : null
  const over = root.over_bytes>0
  const percentage = usage!=null && usage>0 && usage<.1 ? '<0.1%' :
    usage!=null && usage>100 && usage<100.1 ? '>100%' : Math.floor((usage??0)*10)/10+'%'
  const size = formatBytes(root.bytes)+' / '+formatBytes(root.limit_bytes)
  return <div className="quota-usage">
    <div className="row">
      <strong>{size}</strong>
      {usage!=null && <span className="muted">{percentage}</span>}
      {over && <StatusBadge tone="danger">超限 {formatBytes(root.over_bytes)}</StatusBadge>}
      {root.busy ? <StatusBadge tone="info">{usage==null?'正在建立基线':'更新中'}</StatusBadge>
        : usage==null ? <StatusBadge tone="danger">检查失败</StatusBadge>
        : root.errors?.length ? <StatusBadge tone="warning">读取受限</StatusBadge>
        : root.monitoring===false ? <StatusBadge tone="warning">定时检查</StatusBadge>
        : root.complete===false ? <StatusBadge tone="warning">覆盖不全</StatusBadge>
        : !over && <StatusBadge tone="success">未超限</StatusBadge>}
    </div>
    {usage!=null && <div className="insight-track" data-over={over} role="meter" aria-label={root.path+' 配额使用率'}
      aria-valuenow={Math.min(100,usage)} aria-valuemin={0} aria-valuemax={100} aria-valuetext={percentage+' · '+size}>
      <span style={{width:Math.min(100,usage)+'%'}}/>
    </div>}
  </div>
}

function QuotaFiles({root,busy,preview}: {root:Root;busy:boolean;preview:(paths:string[])=>void}) {
  const [page,setPage] = useState(0)
  const [picks,setPicks] = useState(()=>new Map<string,{page:number;bytes:number}>())
  const files = useQuery({queryKey:['directory',root.id,root.generation,page],
    placeholderData:(previous,query)=>query?.queryKey[3]===page?previous:undefined,
    queryFn:()=>desktop('directory_rows',{id:root.id,offset:page*100,limit:100})})
  // A live log can update the snapshot several times while the drawer is open.
  // Preserve the page and unchanged picks, but discard changed or protected rows.
  useEffect(()=>{
    const result=files.data
    if (!result || files.isPlaceholderData) return
    const lastPage=Math.max(0,Math.ceil(result.total/100)-1)
    if (page>lastPage) setPage(lastPage)
    setPicks(current=>{
      if (!current.size) return current
      const available=new Map(result.rows.map(row=>[row.path,row]))
      const next=new Map(current)
      for (const [path,pick] of current) {
        const row=available.get(path)
        if (row ? row.readonly||row.bytes!==pick.bytes : pick.page===page||pick.page>lastPage) next.delete(path)
      }
      return next.size===current.size?current:next
    })
  },[files.data,files.isPlaceholderData,page])
  const locked=busy||files.isPlaceholderData
  if (files.error) return <ErrorNotice error={files.error}/>
  if (files.isPending) return <p role="status">正在读取目录文件…</p>
  if (!files.data.total) return <EmptyState title="当前没有可见文件"/>
  return <section>
    <h3>目录文件 · {files.data.total} 项 {files.isPlaceholderData && <StatusBadge tone="info">刷新中</StatusBadge>}</h3>
    <VirtualRows label="配额目录文件" rows={files.data.rows} rowKey={row=>row.id} height={Math.min(275,files.data.rows.length*66)} rowHeight={66}
      render={row=><div className="quota-file">
        <input type="checkbox" aria-label={row.path} disabled={row.readonly||locked} checked={picks.has(row.path)}
          onChange={()=>setPicks(current=>{
            const next=new Map(current)
            if (!next.delete(row.path)) next.set(row.path,{page,bytes:row.bytes})
            return next
          })}/>
        <PathCopy path={row.path}/>
        <span>{formatBytes(row.bytes)}</span>
        <span className="muted truncate" title={row.reason}>{row.reason}</span>
        {row.readonly?<StatusBadge tone="danger">只读</StatusBadge>:<FileRisk risk={row.risk}/>}
      </div>}/>
    {files.data.total>100 && <Pagination result={files.data} page={page} change={setPage}/>}
    <div className="row diag-actions">
      <span className="muted">已选 {picks.size} 项</span>
      <button disabled={locked||!picks.size} onClick={()=>preview([...picks.keys()])}>预览移入应用回收站</button>
    </div>
  </section>
}

function TraceHelp({name,pid,linux}: {name?:string;pid?:number;linux:boolean}) {
  return <div className="stack">
    <p className="warning">ptrace 权限不足，无法跟踪 {name}（PID {pid}）的写入路径。</p>
    <p>目录用量和空间突增仍会记录。</p>
    {linux && <>
      <p>先检查 Yama 设置。值为 1 时，同用户的非父进程通常也需要目标进程显式授权；不建议关闭全局保护。</p>
      <CopyCommand command="sysctl kernel.yama.ptrace_scope"/>
    </>}
  </div>
}

const vaultStatus:Record<string,string> = {
  vaulted:'已回收',restored:'已恢复',purged:'已永久删除',moving:'回收中',restoring:'恢复中',
  purging:'删除中',failed:'失败',attention:'待核对',
}
type Plan = {kind:'recycle'; value:VaultPreview} | {kind:'restore'|'purge'; value:VaultItem}

export function DirectoryPanel({mode}: {mode:'quota'|'vault'}) {
  const {boot,state:{directories,denied,active,name,pid}} = useDesktopSelection(s=>{
    const selected=mode==='quota'?s.memory.selected:null
    const denied=selected?.trace?.permission_denied
    return {directories:s.directories,denied,active:selected?.trace?.active,
      name:denied?selected?.name:undefined,pid:denied?selected?.key[0]:undefined}
  })
  const {run,busy,error,clearError} = useOperation()
  const [view,setView] = useState<'quota'|'growth'>('quota')
  const [draft,setDraft] = useState('')
  const [limit,setLimit] = useState('10')
  const [rootId,setRootId] = useState('')
  const [showPermissions,setShowPermissions] = useState(false)
  const [plan,setPlan] = useState<Plan|null>(null)
  const [confirmation,setConfirmation] = useState('')
  const [destination,setDestination] = useState('')
  const [message,setMessage] = useState('')
  const root = directories.roots.find(item=>item.id===rootId)
  const bytes = Math.round(Number(limit)*1024**3)
  const growth = useQuery({queryKey:['directory-growth',directories.growth_latest],enabled:mode==='quota'&&view==='growth',
    queryFn:()=>desktop('directory_growth')})

  async function execute() {
    if (!plan) return
    if (plan.kind==='recycle') {
      const result=await desktop('vault_recycle',{token:plan.value.token,confirmed:true})
      if (result.error) throw new Error(result.error)
      setRootId('')
      setMessage(result.message??'已处理应用回收')
    } else if (plan.kind==='restore') {
      await desktop('vault_restore',{id:plan.value.id,destination,confirmed:true})
      setMessage('已执行恢复')
    } else {
      await desktop('vault_purge',{ids:[plan.value.id],confirmed:true,confirmation})
      setMessage('已执行永久删除')
    }
    setPlan(null)
  }
  return <div className="quota-page">
    <div className="row diag-actions">
      <h1>{mode==='quota'?'目录配额':'应用回收站'}</h1>
      {mode==='quota' && <div className="row">
        <button aria-pressed={view==='quota'} onClick={()=>setView('quota')}>目录监测</button>
        <button aria-pressed={view==='growth'} onClick={()=>setView('growth')}>空间突增时间线</button>
      </div>}
    </div>
    {directories.errors?.map((text,index)=><ErrorNotice key={index} error={text}/>)}
    {mode==='quota' ? view==='growth' ? <>
      <ErrorNotice error={growth.error||growth.data?.error}/>
      {growth.isPending ? <p role="status">正在读取空间突增账本…</p> :
        growth.data && <GrowthTimeline events={growth.data.events} monitored={new Set(directories.roots.map(item=>item.id))}
          busy={busy} preview={(event_id,path)=>void run(async()=>setPlan({
            kind:'recycle',value:await desktop('directory_growth_preview',{event_id,path}),
          }))}/>}
    </> : <>
      <section className="panel stack" aria-label="添加目录监测">
        <div className="row">
          <button className="row" disabled={busy} onClick={()=>void run(async()=>{
            const path=await pickFolder()
            if (typeof path==='string') setDraft(path)
          })}><FolderOpen size={16} aria-hidden/>选择监测目录</button>
          {draft && <PathCopy path={draft}/>}
          <label>阈值 <input type="number" min={1/1024**3} step="any" aria-label="阈值 GiB" value={limit}
            onChange={event=>setLimit(event.target.value)}/> GiB</label>
          <button className="primary" disabled={busy||!draft||!Number.isSafeInteger(bytes)||bytes<1} onClick={()=>void run(async()=>{
            await desktop('directory_add',{path:draft,limit_bytes:bytes})
            setDraft('');setMessage('已添加监测')
          })}>添加监测</button>
          <span className="muted">超限仅提示</span>
          <InfoTip label="目录监测说明">按普通文件的逻辑大小统计，不阻止写入。忽略符号链接、重解析点和无法访问项。{boot.platform==='Linux'?'inotify ':''}递归通知覆盖不全时每 30 秒补查。</InfoTip>
        </div>
        {denied && <div className="row" role="status">
          <StatusBadge tone="warning">写入跟踪受限</StatusBadge>
          <button aria-haspopup="dialog" onClick={()=>setShowPermissions(true)}>查看权限说明</button>
        </div>}
      </section>
      <section className="stack" aria-label="监测目录">
        {!directories.roots.length && !directories.errors?.length && <EmptyState title="尚未监测目录">选择目录，设置提醒阈值。</EmptyState>}
        {directories.roots.map(item=><article key={item.id} className="quota-card">
          <div className="quota-card-title"><FolderOpen size={17} aria-hidden/><PathCopy path={item.path}/></div>
          <QuotaUsage root={item}/>
          <button className="row" aria-haspopup="dialog" aria-label={'查看详情：'+item.path}
            onClick={()=>{clearError();setRootId(item.id)}}>查看详情<ChevronRight size={15} aria-hidden/></button>
        </article>)}
      </section>
      {showPermissions && <DetailDrawer title="写入跟踪权限" onClose={()=>setShowPermissions(false)}>
        {denied?<TraceHelp name={name} pid={pid} linux={boot.platform==='Linux'}/>:<EmptyState title="当前没有写入跟踪权限异常"/>}
      </DetailDrawer>}
      {root && <DetailDrawer title="目录详情" onClose={()=>setRootId('')} busy={busy||!!plan}>
        <div className="stack quota-details">
          <PathCopy path={root.path}/>
          <QuotaUsage root={root}/>
          <div className="muted">{root.status}{root.checked_at?' · '+clock(root.checked_at):''}</div>
          {!!root.errors?.length && <AdvancedOptions title={'读取异常（'+root.errors.length+'）'}>
            <ul className="warning confirm-list" tabIndex={0}>{root.errors.map((text,index)=><li key={index}>{text}</li>)}</ul>
          </AdvancedOptions>}
          <section>
            <div className="row">
              <h3>活跃写入进程</h3><span className="muted">近 60 秒 · Top 3</span>
              <InfoTip label="写入关联说明">只显示文件跟踪记录命中的路径。没有记录不表示没有写入。</InfoTip>
            </div>
            {root.top_writers.length ? <ul>{root.top_writers.map(writer=><li className="row" key={writer.key.join(':')}>
              <Link className="diag-link" to={'/memory?pid='+writer.key[0]+'&created='+writer.key[1]}>
                {writer.name} · PID {writer.key[0]}
              </Link>
              <span className="muted" title={'最后写入 '+clock(writer.last_write_at)}>{writer.path_count} 条路径</span>
            </li>)}</ul> : <p className="muted">{denied?'写入者信息不完整':active?'近 60 秒未追踪到写入':'暂无记录，可在内存监测中开启文件跟踪'}</p>}
            {denied && <AdvancedOptions title="写入跟踪权限受限">
              <TraceHelp name={name} pid={pid} linux={boot.platform==='Linux'}/>
            </AdvancedOptions>}
          </section>
          {root.bytes!=null && <QuotaFiles key={root.id} root={root} busy={busy}
            preview={paths=>void run(async()=>setPlan({kind:'recycle',value:await desktop('vault_preview',{paths,source:'quota'})}))}/>}
          <ErrorNotice error={!plan&&error}/>
          <div className="row diag-actions quota-remove">
            <span className="muted">停止监测，不删除目录或文件。</span>
            <button disabled={busy} onClick={()=>void run(async()=>{
              await desktop('directory_remove',{id:root.id})
              setRootId('');setMessage('已移除监测')
            })}>移除监测</button>
          </div>
        </div>
      </DetailDrawer>}
    </> : <section className="panel">
      <p className="muted">同分区回收通常不会立即释放空间。永久删除需单独确认。</p>
      {!directories.vault.length ? <EmptyState title="暂无回收记录"/> :
        <VirtualRows label="应用回收记录" rows={directories.vault} rowKey={item=>item.id} height={Math.min(340,directories.vault.length*74)} rowHeight={74}
          render={item=><div className="quota-vault">
            <div><PathCopy path={item.original}/><div className="row">
              <span className="muted">{formatBytes(item.bytes)}</span>
              <StatusBadge tone={item.status==='attention'||item.status==='failed'?'warning':'neutral'}>{vaultStatus[item.status]??item.status}</StatusBadge>
            </div></div>
            <button disabled={item.status!=='vaulted'||busy} onClick={()=>{clearError();setDestination(item.original);setPlan({kind:'restore',value:item})}}>恢复</button>
            <button disabled={item.status!=='vaulted'||busy} onClick={()=>{clearError();setConfirmation('');setPlan({kind:'purge',value:item})}}>预览永久删除</button>
          </div>}/>}
    </section>}
    <ErrorNotice error={!root&&!plan&&error}/>{message && !error && <p role="status">{message}</p>}
    {plan && <Confirm title={plan.kind==='purge'?'永久删除确认':plan.kind==='restore'?'恢复项目确认':'应用回收预览'}
      confirm={plan.kind==='purge'?'永久删除':plan.kind==='restore'?'确认恢复':'确认移入'} close={()=>setPlan(null)} busy={busy}
      danger={plan.kind==='purge'} required={plan.kind!=='purge'} onConfirm={()=>void run(execute)}
      confirmDisabled={plan.kind==='recycle'?!plan.value.files.length:plan.kind==='purge'?confirmation!=='删除':!destination.trim()}>
      {plan.kind==='recycle' ? <VaultPreviewDetails preview={plan.value}/> :
        <p className="insight-confirm"><PathCopy path={plan.value.original}/> · {formatBytes(plan.value.bytes)}</p>}
      {plan.kind==='purge' && <div className="stack">
        <p className="warning">将永久删除此回收项目及其全部内容，删除后无法恢复。</p>
        <label>输入「删除」以确认 <input aria-label="永久删除确认文字" value={confirmation} onChange={event=>setConfirmation(event.target.value)}/></label>
      </div>}
      {plan.kind==='restore' && <label className="stack">恢复目标（同一分区，不覆盖已有文件）
        <input value={destination} onChange={event=>setDestination(event.target.value)}/>
      </label>}
      <ErrorNotice error={error}/>
    </Confirm>}
  </div>
}
