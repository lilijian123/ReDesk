import { useEffect, useState, type FormEvent, type InputHTMLAttributes } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FolderSearch, PackageOpen } from 'lucide-react'
import { Confirm, ErrorNotice, Pagination, Panel, VirtualRows, useDesktop, useOperation } from '../components/ui'
import { AdvancedOptions } from '../components/AdvancedOptions'
import { EmptyState } from '../components/EmptyState'
import { InfoTip } from '../components/InfoTip'
import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import type { Dependency, DependencyRow, Plan, ResidueConfidence, Residues, VaultPreview } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop, pickFolder } from '../lib/tauri'
import { VaultPreviewDetails } from './VaultPreviewDetails'
import './cleanup-insights.css'

// Invalidate the previous selection immediately, but wait for a complete
// search term before querying the package database across the desktop bridge.
function useAppSearch(reset:()=>void) {
  const [text,setText]=useState('')
  const [query,setQuery]=useState('')
  const [composing,setComposing]=useState(false)
  const term=text.trim()
  const pending=composing||term!==query
  useEffect(()=>{
    if (composing||term===query) return
    const timeout=setTimeout(()=>setQuery(term),150)
    return ()=>clearTimeout(timeout)
  },[term,query,composing])
  function commit() { if (!composing) setQuery(term) }
  const input:InputHTMLAttributes<HTMLInputElement> = {
    type:'search',value:text,
    onChange:event=>{
      const next=event.target.value
      reset()
      setText(next)
      if (!next.trim()) setQuery('')
    },
    onCompositionStart:()=>{reset();setComposing(true)},
    onCompositionEnd:()=>setComposing(false),
    onKeyDown:event=>{
      if (event.key==='Enter'&&!event.nativeEvent.isComposing) commit()
    },
  }
  return {input,query,pending,commit}
}

function AppScan() {
  const {boot,state:{apps}} = useDesktop('apps')
  const {run,busy,error} = useOperation()
  const [roots,setRoots] = useState<string[]>([])
  const [source,setSource] = useState('')
  const [page,setPage] = useState(0)
  const search = useAppSearch(()=>setPage(0))
  const ready = !apps.busy&&!apps.error&&apps.generation>0
  const idle = !ready&&!apps.busy&&!apps.error&&!error&&!roots.length
  const result = useQuery({queryKey:['app-rows',apps.generation,page,source,search.query],enabled:ready&&!search.pending,
    queryFn:()=>desktop('app_rows',{offset:page*100,limit:100,source,query:search.query})})
  return <section aria-label="应用扫描" className={idle?'panel app-start':'panel'}>
    {idle && <h2><FolderSearch size={32} strokeWidth={1.6} aria-hidden/>查看应用来源和安装路径</h2>}
    <div className="row">
      <button disabled={busy||apps.busy} onClick={()=>void run(async()=>{
        const folder=await pickFolder()
        if (typeof folder==='string') setRoots(paths=>[...new Set([...paths,folder])])
      })}>添加应用目录</button>
      {!!roots.length && <button disabled={apps.busy||busy} onClick={()=>setRoots([])}>恢复系统登记范围</button>}
      <button className="primary" disabled={busy||apps.busy} onClick={()=>void run(async()=>{
        await desktop('apps_scan',{roots:roots.length?roots:null});setPage(0)
      })}>开始应用扫描</button>
      <InfoTip label="应用扫描范围">{boot.platform==='Linux'?
        '读取 XDG、Snap、Flatpak 桌面登记或指定目录内的 .desktop 文件；dpkg 提供版本和维护者。裸 ELF 和未登记 AppImage 不计入。':
        '读取系统登记的应用或指定目录中的应用信息。扫描不会卸载应用。'}</InfoTip>
      <span role="status"><StatusBadge tone={apps.error?'danger':apps.busy?'info':apps.skipped||apps.errors?.length?'warning':ready?'success':'neutral'}>
        {apps.stage}
      </StatusBadge></span>
    </div>
    {roots.map(path=><div key={path}><PathCopy path={path}/></div>)}
    <ErrorNotice error={error||apps.error||result.error}/>
    {!!apps.skipped && <p className="warning">跳过 {apps.skipped} 项</p>}
    {!!apps.errors?.length && <AdvancedOptions title={'扫描异常（'+apps.errors.length+'）'}>
      <ul className="confirm-list" tabIndex={0}>{apps.errors.map((text,index)=><li key={index}>{text}</li>)}</ul>
    </AdvancedOptions>}
    {ready && <>
      <div className="row app-filters">
        <input {...search.input} aria-label="搜索应用" placeholder="搜索应用"/>
        <select aria-label="应用来源" value={source} onChange={event=>{search.commit();setSource(event.target.value);setPage(0)}}>
          <option value="">全部来源</option>{boot.app_sources.map(item=><option key={item}>{item}</option>)}</select>
        {!search.pending && result.data && <span className="muted">{result.data.total} 项</span>}
      </div>
      {search.pending||result.isPending ? <p role="status">正在读取应用…</p> : result.data && (result.data.total ? <>
        <VirtualRows label="应用列表" rows={result.data.rows} height={Math.min(340,result.data.rows.length*70)} rowHeight={70} rowKey={item=>item.id}
          render={row=><div className="app-entry">
            <div className="truncate" title={[row.name,row.version,row.publisher].filter(Boolean).join(' · ')}>
              <strong>{row.name}</strong> <span className="muted">{[row.version,row.publisher].filter(Boolean).join(' · ')}</span>
            </div>
            <StatusBadge>{row.source}</StatusBadge>
            {row.path && <PathCopy path={row.path}/>}
          </div>}/>
        {(page>0||result.data.total>100) && <Pagination result={result.data} page={page} change={setPage}/>}
      </> : <EmptyState title="未找到匹配的应用"/>)}
    </>}
  </section>
}

const confidenceLabels = {high:'高置信度',medium:'中置信度',low:'低置信度'}
function ConfidenceLabel({confidence}: {confidence:ResidueConfidence}) {
  return <StatusBadge tone={confidence==='high'?'info':confidence==='medium'?'warning':'danger'}>{confidenceLabels[confidence]}</StatusBadge>
}

function ResiduePanel({residues, update}: {residues:Residues;update:(value:Residues)=>void}) {
  const {busy,run,error,clearError} = useOperation()
  const [chosen,setChosen] = useState(()=>new Set(residues.items.filter(item=>item.confidence==='high').map(item=>item.id)))
  const [confirm,setConfirm] = useState(false)
  const [message,setMessage] = useState('')
  const items = residues.items.filter(item=>chosen.has(item.id))
  return <Panel title="卸载后残留">
    <div className="row">
      <StatusBadge tone={residues.complete?'success':'warning'}>{residues.complete?'已核验':'核验不完整'}</StatusBadge>
      <span>可回收 {residues.items.length} 项</span>
      <InfoTip label="残留置信度说明">置信度表示残留归属的把握，不代表文件没有价值。默认只勾选高置信度项目，人工核对项不可回收。</InfoTip>
    </div>
    {!!residues.notes.length && <AdvancedOptions title="核验范围与异常">
      <ul className="confirm-list" tabIndex={0}>{residues.notes.map((note,index)=><li key={index}>{note}</li>)}</ul>
    </AdvancedOptions>}
    {!!residues.items.length && <>
      <VirtualRows label="可回收残留" rows={residues.items} height={Math.min(220,residues.items.length*70)} rowHeight={70} rowKey={item=>item.id}
        render={item=><div className="app-residue">
          <input type="checkbox" aria-label={item.path} checked={chosen.has(item.id)} disabled={busy}
            onChange={()=>setChosen(current=>{
              const next=new Set(current)
              if (!next.delete(item.id)) next.add(item.id)
              return next
            })}/>
          <PathCopy path={item.path}/><span>{formatBytes(item.bytes)}</span>
          <span className="muted truncate" title={item.evidence}>{item.owner} · {item.evidence}</span>
          <ConfidenceLabel confidence={item.confidence}/>
        </div>}/>
      <div className="row">
        <button disabled={busy||!items.length} onClick={()=>{clearError();setConfirm(true)}}>预览残留回收</button>
        <span className="muted">已选 {items.length} 项</span>
      </div>
    </>}
    {!!residues.review_only?.length && <AdvancedOptions title={'需人工核对的路径（'+residues.review_only.length+' 项）'}>
      <VirtualRows label="只读残留线索" rows={residues.review_only} height={Math.min(220,residues.review_only.length*70)} rowHeight={70} render={item=><div className="app-entry">
        <PathCopy path={item.path}/><ConfidenceLabel confidence={item.confidence}/>
        <span className="muted truncate" title={item.evidence}>{item.owner} · {item.evidence}</span>
      </div>}/>
    </AdvancedOptions>}
    {message && <p role="status">{message}</p>}
    {confirm && <Confirm title="残留回收确认" confirm="确认回收残留" busy={busy} close={()=>setConfirm(false)} confirmDisabled={!items.length}
      onConfirm={()=>void run(async()=>{
        const result=await desktop('deps_residue_recycle',{token:residues.token,ids:items.map(item=>item.id),confirmed:true})
        setMessage(result.message??'已处理残留');setConfirm(false);setChosen(new Set());update(result.residues)
      })}>
      <p>复核文件身份后，将以下 {items.length} 项移入应用回收站，同分区回收不会立即释放空间。</p>
      <p className="warning">可能包含应用配置或用户数据，请先核对文件用途。</p>
      {!residues.complete && <p className="warning">部分路径未能核验。</p>}
      <ul className="confirm-list insight-confirm" tabIndex={0}>{items.map(item=><li key={item.id}>
        <ConfidenceLabel confidence={item.confidence}/> <PathCopy path={item.path}/> · {formatBytes(item.bytes)}
        <p className="muted">{item.owner} · {item.evidence}</p>
      </li>)}</ul>
      <ErrorNotice error={error}/>
    </Confirm>}
  </Panel>
}

function PortableForm({row,options,save,cancel,busy}: {row?:Dependency;options:DependencyRow[];save:(data:{path:string;name:string;dependencies:string[]|null;is_dependency:boolean})=>void;cancel:()=>void;busy:boolean}) {
  const {run,error} = useOperation()
  const [path,setPath] = useState(row?.path??'')
  const [known,setKnown] = useState(row?.dependency_status==='known')
  const [relations,setRelations] = useState(row?.dependencies.map((item)=>item.id)??[])
  const candidates = [...new Map([...row?.dependencies??[],...options].filter((item)=>item.id!==row?.id).map((item)=>[item.id,item])).values()]
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values=new FormData(event.currentTarget)
    save({path,name:String(values.get('name')).trim(),dependencies:known?relations:null,is_dependency:values.get('dependency')==='on'})
  }
  return <Panel title={row?'编辑便携应用':'登记便携应用'}>
    <form className="stack" onSubmit={submit}>
      <div className="row"><input aria-label="便携应用名称" name="name" placeholder="应用名称" required defaultValue={row?.name}/>
        <button type="button" onClick={()=>void run(async()=>{const folder=await pickFolder();if(typeof folder==='string')setPath(folder)})}>选择便携目录</button>{path && <PathCopy path={path}/>}</div>
      <label><input type="checkbox" name="dependency" defaultChecked={row?.is_dependency}/> 登记为依赖</label>
      <label><input type="checkbox" checked={known} onChange={(event)=>setKnown(event.target.checked)}/> 手动声明依赖</label>
      {known && <label>声明依赖（可多选） <select multiple value={relations} onChange={(event)=>setRelations(Array.from(event.target.selectedOptions,(option)=>option.value))}>
        {candidates.map((item)=><option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
      <ErrorNotice error={error}/>
      <div className="row"><button type="button" onClick={cancel}>取消</button><button disabled={!path||busy}>保存登记</button></div>
    </form>
  </Panel>
}

type AppPlan = {kind:'manager';value:Plan;mode:'remove'|'purge';target:Dependency}
  | {kind:'portable';value:VaultPreview;target:Dependency}

function protectedApp(item:DependencyRow) {
  return item.essential || item.framework || item.system
}

function AppRisk({item}: {item:DependencyRow}) {
  if (protectedApp(item)) return <StatusBadge>受保护</StatusBadge>
  if (item.config_only) return <StatusBadge tone="warning">仅剩配置</StatusBadge>
  if (item.orphan) return <StatusBadge tone="warning">孤儿候选</StatusBadge>
  if (item.present===false) return <StatusBadge>已移走</StatusBadge>
  if (item.keep) return <StatusBadge tone="info">手动保留</StatusBadge>
  return null
}

function Impact({plan}: {plan:AppPlan}) {
  const {target} = plan
  const references = target.reverse_dependencies
  return <>
    <div className="row">
      {plan.kind==='manager'?<StatusBadge tone="danger">不可撤销</StatusBadge>:<StatusBadge tone="warning">整目录回收</StatusBadge>}
      <strong>{target.name}</strong>
      <span className="muted">{target.source} {target.version}</span>
    </div>
    {!!references.length && <p className="warning">以下项目依赖它，操作可能影响正常使用：{references.map(item=>item.name).join('、')}。</p>}
    {target.dependency_status==='unknown' && <p className="warning">依赖关系未知，无法排除对其他应用的影响。</p>}
    {plan.kind==='manager' ? <>
      <p className="warning">正式卸载不进入应用回收站，ReDesk 无法撤销。
        {plan.mode==='purge' && '清除模式会永久移除该包管理器负责的配置或数据，请先备份。'}
      </p>
      <p>{plan.value.message} {plan.value.permission}</p>
      {plan.value.affected?.some(item=>item.id===target.id) ? <>
        <h3>受影响项目 · {plan.value.affected.length} 项</h3>
        <ul className="confirm-list" tabIndex={0}>{plan.value.affected.map(item=><li key={item.id}>
          <strong>{item.name}</strong> {item.version} <AppRisk item={item}/>
        </li>)}</ul>
      </> : <p role="alert" className="warning">未能核对所选项目，请取消并重新预览。</p>}
      {!plan.value.file_list_complete && <p className="warning">清单可能不完整，未列出的文件也可能被移除。</p>}
      {plan.value.notes?.map((note,index)=><p key={index}>{note}</p>)}
      {!!plan.value.registered_files?.length && <AdvancedOptions title={'登记路径（'+plan.value.registered_files.length+' 项）'}>
        <VirtualRows label="包管理器登记路径" rows={plan.value.registered_files} height={Math.min(210,plan.value.registered_files.length*66)} rowHeight={66} render={item=><div>
          <PathCopy path={item.path}/>
          <div className="muted truncate">{item.package} · {item.kind==='conffile'?'登记配置':'包管理器处理'}</div>
        </div>}/>
      </AdvancedOptions>}
      {!!plan.value.changes?.length && <AdvancedOptions title="查看包管理器变更">
        <ul className="confirm-list" tabIndex={0}>{plan.value.changes.map((change,index)=><li key={index}>{change}</li>)}</ul>
      </AdvancedOptions>}
    </> : <>
      <p className="warning">整个便携应用目录及其文件都会移走，包括其中的配置和个人数据。{target.keep && '此应用已标记为手动保留。'}</p>
      <VaultPreviewDetails preview={plan.value}/>
    </>}
  </>
}

function DependencyPanel() {
  const {boot,state:{dependencies}} = useDesktop('dependencies')
  const {run,busy,error} = useOperation()
  const [page,setPage] = useState(0)
  const [filter,setFilter] = useState('all')
  const [id,setId] = useState('')
  const [mode,setMode] = useState<'remove'|'purge'>('remove')
  const [plan,setPlan] = useState<AppPlan|null>(null)
  const [form,setForm] = useState<'add'|'edit'|null>(null)
  const [residueUpdate,setResidueUpdate] = useState<Residues|null>(null)
  const [message,setMessage] = useState('')
  const search = useAppSearch(()=>{setPage(0);select('')})
  const ready = dependencies.generation>0&&!dependencies.busy
  const rows = useQuery({queryKey:['dependencies',dependencies.generation,page,search.query,filter],enabled:ready&&!search.pending,
    queryFn:()=>desktop('deps_rows',{offset:page*100,limit:100,query:search.query,orphans:filter==='orphans',config_only:filter==='config'})})
  const details = useQuery({queryKey:['dependency',dependencies.generation,id],enabled:!!id&&!dependencies.busy,queryFn:()=>desktop('deps_details',{id})})
  const latest = dependencies.result?.residues?.token
  const residues = useQuery({queryKey:['residues',latest],enabled:!!latest&&residueUpdate?.token!==latest,queryFn:()=>desktop('deps_residues')})
  const currentResidues = residueUpdate?.token===latest ? residueUpdate : residues.data
  const row = !search.pending&&details.data?.id===id ? details.data : undefined
  const canPurge = !!row && ['APT','Snap','Flatpak'].includes(row.source)
  const selectedMode = row?.config_only?'purge':mode
  const locked = busy||dependencies.busy
  const idle = !ready&&!locked&&!form&&!error&&!dependencies.error&&!currentResidues
  function select(next:string) {setId(next);setMode('remove');setForm(null)}
  return <>
    <section aria-label="卸载与残留" className={idle?'panel app-start':'panel'}>
      {idle && <h2><PackageOpen size={32} strokeWidth={1.6} aria-hidden/>先核对依赖，再决定是否卸载</h2>}
      <div className="row">
        <button className="primary" disabled={locked} onClick={()=>void run(async()=>{
          setMessage('');await desktop('deps_scan');setPage(0);select('')
        })}>{boot.platform==='Linux'?'读取 APT 与便携登记':'读取应用与便携登记'}</button>
        <button disabled={locked} onClick={()=>setForm('add')}>登记便携应用</button>
        <InfoTip label="卸载与残留说明">读取登记不会卸载应用。孤儿候选仍需核对，模拟卸载后会列出受影响项目。便携应用只提供目录回收。</InfoTip>
        {dependencies.busy && <span role="status"><StatusBadge tone="info">{dependencies.stage||'读取中'}</StatusBadge></span>}
      </div>
      {message && <p role="status">{message}</p>}
      <ErrorNotice error={(!plan&&error)||rows.error||details.error||residues.error||dependencies.error}/>
      {dependencies.errors?.map((text,index)=><p className="warning" key={index}>{text}</p>)}
      {ready && <>
        <div className="row app-filters">
          <input {...search.input} aria-label="搜索软件包" placeholder="搜索软件包" disabled={locked}/>
          <select aria-label="依赖筛选" value={filter} disabled={locked}
            onChange={event=>{search.commit();setFilter(event.target.value);setPage(0);select('')}}>
            <option value="all">全部项目</option><option value="orphans">孤儿候选</option><option value="config">已卸载 · 残留配置</option>
          </select>
          {!search.pending && rows.data && <span className="muted">{rows.data.total} 项</span>}
        </div>
        <div className="columns app-columns">
          <div>
            {search.pending||rows.isPending ? <p role="status">正在读取软件包…</p> : rows.data && (rows.data.total ? <>
              <VirtualRows label="已登记软件与便携清单" rows={rows.data.rows} rowKey={item=>item.id} height={Math.min(340,rows.data.rows.length*54)} rowHeight={54}
                render={item=><button className="app-item" disabled={busy} aria-pressed={id===item.id} onClick={()=>select(item.id)}>
                  <span className="truncate" title={item.name}>{item.name}</span>
                  <span className="muted">{item.source}</span><AppRisk item={item}/>
                </button>}/>
              {(page>0||rows.data.total>100) && <Pagination result={rows.data} page={page} change={next=>{setPage(next);select('')}}/>}
            </> : <EmptyState title="未找到匹配的项目"/>)}
          </div>
          {row ? <section key={row.id} className="stack app-details">
            <div className="row">
              <h3>{row.name}</h3><span className="muted">{row.source} {row.version}</span>
              <AppRisk item={row}/>
            </div>
            {row.path && <PathCopy path={row.path}/>}
            <div className="row">
              {row.dependency_status==='unknown' && <StatusBadge tone="warning">依赖未知</StatusBadge>}
              {!!row.reverse_dependencies.length && <StatusBadge tone="warning">被依赖 · {row.reverse_dependencies.length} 项</StatusBadge>}
              {row.source==='Portable'?<StatusBadge tone="warning">整目录回收</StatusBadge>:
                protectedApp(row)||!row.uninstall_available?<StatusBadge>不可卸载</StatusBadge>:
                  selectedMode==='purge'?<StatusBadge tone="danger">永久清除配置或数据</StatusBadge>:
                    <StatusBadge tone="warning">正式卸载不可撤销</StatusBadge>}
            </div>
            <ul aria-label="软件包依赖树">
              {[{label:'依赖',entries:row.dependencies},{label:'被依赖',entries:row.reverse_dependencies}].map(({label,entries})=>
                <li key={label}>{entries.length ? <AdvancedOptions title={label+'（'+entries.length+'）'}>
                  <div className="row">{entries.map(item=><button key={item.id} disabled={busy} onClick={()=>select(item.id)}>{item.name}</button>)}</div>
                </AdvancedOptions> : <span className="muted">{label} · 暂无已知关系</span>}</li>)}
            </ul>
            {row.source==='Portable' ? <div className="row">
              <button disabled={locked} onClick={()=>setForm('edit')}>编辑关系</button>
              <button disabled={locked} onClick={()=>void run(async()=>{await desktop('portable_keep',{id:row.id,keep:!row.keep})})}>
                {row.keep?'取消保留':'手动保留'}
              </button>
              <button disabled={locked||row.present===false} onClick={()=>void run(async()=>setPlan({
                kind:'portable',target:row,value:await desktop('portable_preview',{id:row.id}),
              }))}>预览目录回收</button>
            </div> : <div className="row">
              <select aria-label="卸载方式" value={selectedMode} disabled={locked||row.config_only||!canPurge||protectedApp(row)}
                onChange={event=>setMode(event.target.value==='purge'?'purge':'remove')}>
                <option value="remove">remove · 普通卸载</option>
                {canPurge && <option value="purge">purge · 清除配置或数据</option>}
              </select>
              <button disabled={locked||!row.uninstall_available||protectedApp(row)} onClick={()=>void run(async()=>{
                const value=await desktop('deps_preview',{ids:[row.id],purge:selectedMode==='purge'})
                setPlan({kind:'manager',target:row,mode:selectedMode,value})
              })}>模拟卸载</button>
            </div>}
          </section> : id&&details.isPending?<p role="status">正在读取依赖…</p>:
            !search.pending&&!!rows.data?.total&&<EmptyState title="选择项目查看依赖和清理选项"/>}
        </div>
      </>}
    </section>
    {form && <PortableForm key={form+id} options={rows.data?.rows??[]} busy={locked} row={form==='edit'?row:undefined} cancel={()=>setForm(null)} save={data=>void run(async()=>{
      const result=await desktop('portable_register',data);select(result.id);setMessage('已保存便携登记')
    })}/>}
    {plan && <Confirm title={plan.kind==='manager'?plan.target.source+' '+plan.mode+' 确认':'便携目录回收确认'}
      confirm={plan.kind==='manager'?'确认执行 '+plan.mode:'确认移入应用回收站'} busy={busy} close={()=>setPlan(null)}
      danger={plan.kind==='manager'} confirmDisabled={dependencies.busy||(plan.kind==='manager'
        ? !plan.value.affected?.some(item=>item.id===plan.target.id) : !plan.value.files.length)}
      onConfirm={()=>void run(async()=>{
        if (plan.kind==='manager') {
          const result=await desktop('deps_uninstall',{token:plan.value.token,confirmed:true})
          setResidueUpdate(result.residues??null)
          setMessage(result.error||result.message||'操作完成')
          if (!result.error) select('')
        } else {
          const result=await desktop('vault_recycle',{token:plan.value.token,confirmed:true})
          setMessage(result.error||result.message||'操作完成')
          if (!result.error) select('')
        }
        setPlan(null)
      })}>
      <Impact plan={plan}/>
      <ErrorNotice error={error}/>
    </Confirm>}
    {currentResidues && <ResiduePanel key={currentResidues.token} residues={currentResidues} update={setResidueUpdate}/>}
  </>
}

export function AppsPage() {
  const [tab,setTab] = useState('manage')
  return <div className="apps-page">
    <div className="row diag-actions">
      <h1>应用清理</h1>
      <nav className="row" aria-label="应用工具">
        <button aria-pressed={tab==='manage'} onClick={()=>setTab('manage')}>卸载与残留</button>
        <button aria-pressed={tab==='scan'} onClick={()=>setTab('scan')}>应用扫描</button>
      </nav>
    </div>
    {tab==='scan'?<AppScan/>:<DependencyPanel/>}
  </div>
}
