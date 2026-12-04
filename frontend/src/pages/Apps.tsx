import { useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Confirm, ErrorNotice, Pagination, Panel, VirtualRows, useDesktop, useOperation } from '../components/ui'
import type { Dependency, DependencyRow, Plan, ResidueConfidence, Residues, VaultPreview } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop, pickFolder } from '../lib/tauri'

function AppScan() {
  const {boot,state:{apps}} = useDesktop()
  const {run,busy,error} = useOperation()
  const [roots,setRoots] = useState<string[]>([])
  const [source,setSource] = useState('')
  const [search,setSearch] = useState('')
  const [page,setPage] = useState(0)
  const result = useQuery({queryKey:['app-rows',apps.generation,page,source,search],enabled:!apps.busy&&apps.generation>0,
    queryFn:()=>desktop('app_rows',{offset:page*100,limit:100,source,query:search})})
  return <Panel title="应用扫描">
    <p className="muted">读取 XDG、Snap、Flatpak 桌面登记，以及指定目录内的 .desktop 依据。dpkg 提供版本和软件包维护者。裸 ELF 和未登记 AppImage 不列为应用。</p>
    <div className="row">
      <button disabled={busy||apps.busy} onClick={()=>void run(async()=>{const folder=await pickFolder();if(typeof folder==='string')setRoots((paths)=>[...new Set([...paths,folder])])})}>添加应用目录</button>
      <button disabled={!roots.length} onClick={()=>setRoots([])}>恢复系统登记范围</button>
      <button className="primary" disabled={busy||apps.busy} onClick={()=>void run(async()=>{await desktop('apps_scan',{roots:roots.length?roots:null});setPage(0)})}>开始应用扫描</button>
    </div>
    {roots.map((root)=><p className="muted" key={root}>{root}</p>)}
    <p role="status">{apps.stage}</p><ErrorNotice error={error||apps.error||result.error}/>
    <div className="row">
      <input aria-label="搜索应用" placeholder="搜索应用" value={search} onChange={(event)=>{setSearch(event.target.value);setPage(0)}}/>
      <select aria-label="应用来源" value={source} onChange={(event)=>{setSource(event.target.value);setPage(0)}}>
        <option value="">全部来源</option>{boot.app_sources.map((item)=><option key={item}>{item}</option>)}</select>
    </div>
    <VirtualRows label="应用列表" rows={result.data?.rows??[]} render={(row)=><div className="truncate" title={row.path}>
      <strong>{row.name}</strong> · {row.source} · {row.version||'版本未登记'} · {row.publisher||'维护者未登记'}<br/><span className="muted">{row.path}</span></div>}/>
    <Pagination result={result.data} page={page} change={setPage}/>
  </Panel>
}

const confidenceLabels = {high:'高置信度',medium:'中置信度',low:'低置信度'}

function ConfidenceLabel({confidence}: {confidence: ResidueConfidence}) {
  return <span className="residue-confidence" data-confidence={confidence}>{confidenceLabels[confidence]}</span>
}

function ResiduePanel({residues, update}: {residues:Residues;update:(value:Residues)=>void}) {
  const {busy,run,error} = useOperation()
  const [chosen,setChosen] = useState(()=>residues.items.filter((item)=>item.confidence==='high').map((item)=>item.id))
  const [confirm,setConfirm] = useState(false)
  const [message,setMessage] = useState('')
  const items = residues.items.filter((item)=>chosen.includes(item.id))
  return <Panel title="卸载后残留">
    {residues.notes.map((note,index)=><p className="muted" key={index}>{note}</p>)}
    {!residues.items.length && <p>{residues.complete?'未发现已确认可回收的残留。':'本次残留核验未完成。'}</p>}
    <VirtualRows label="可回收残留" rows={residues.items} height={220} render={(item)=><div>
      <label className="row"><input type="checkbox" checked={chosen.includes(item.id)} onChange={()=>setChosen(chosen.includes(item.id)?chosen.filter((id)=>id!==item.id):[...chosen,item.id])}/>
        <ConfidenceLabel confidence={item.confidence}/>
        <span title={item.path} className="truncate max-w-[45vw]">{item.path}</span> {formatBytes(item.bytes)}</label>
      <span className="muted">{item.owner} {item.evidence}</span></div>}/>
    {!!residues.review_only?.length && <details>
      <summary>需人工核对的路径（{residues.review_only.length} 项）</summary>
      <VirtualRows label="只读残留线索" rows={residues.review_only} height={220} render={(item)=><div>
        <ConfidenceLabel confidence={item.confidence}/> <span title={item.path} className="truncate max-w-[45vw]">{item.path}</span><br/>
        <span className="muted">{item.owner} · {item.evidence}</span>
      </div>}/>
    </details>}
    <button disabled={busy||!chosen.length} onClick={()=>setConfirm(true)}>预览残留回收</button>
    <p role="status">{message}</p>
    {confirm && <Confirm title="残留回收确认" confirm="确认回收残留" busy={busy} close={()=>setConfirm(false)} onConfirm={()=>void run(async()=>{
      const result=await desktop('deps_residue_recycle',{token:residues.token,ids:chosen,confirmed:true})
      setMessage(result.message??'已处理残留');setConfirm(false);setChosen([]);update(result.residues)
    })}><p>经身份复核后，可回收的残留将移入应用回收站。</p>
      <ul className="confirm-list">{items.map((item)=><li key={item.id}><ConfidenceLabel confidence={item.confidence}/> {item.path}</li>)}</ul>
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
        <button type="button" onClick={()=>void run(async()=>{const folder=await pickFolder();if(typeof folder==='string')setPath(folder)})}>选择便携目录</button><span>{path}</span></div>
      <label><input type="checkbox" name="dependency" defaultChecked={row?.is_dependency}/> 登记为依赖</label>
      <label><input type="checkbox" checked={known} onChange={(event)=>setKnown(event.target.checked)}/> 手动声明依赖</label>
      {known && <label>声明依赖（可多选） <select multiple value={relations} onChange={(event)=>setRelations(Array.from(event.target.selectedOptions,(option)=>option.value))}>
        {candidates.map((item)=><option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
      <ErrorNotice error={error}/>
      <div className="row"><button type="button" onClick={cancel}>取消</button><button disabled={!path||busy}>保存登记</button></div>
    </form>
  </Panel>
}

function DependencyPanel() {
  const {state:{dependencies}} = useDesktop()
  const {run,busy,error} = useOperation()
  const [page,setPage] = useState(0)
  const [search,setSearch] = useState('')
  const [filter,setFilter] = useState('all')
  const [id,setId] = useState('')
  const [mode,setMode] = useState<'remove'|'purge'>('remove')
  const [plan,setPlan] = useState<{kind:'manager';value:Plan;mode:'remove'|'purge'}|{kind:'portable';value:VaultPreview}|null>(null)
  const [form,setForm] = useState<'add'|'edit'|null>(null)
  const [residueUpdate,setResidueUpdate] = useState<Residues|null>(null)
  const [message,setMessage] = useState('')
  const rows = useQuery({queryKey:['dependencies',dependencies.generation,page,search,filter],enabled:dependencies.generation>0&&!dependencies.busy,
    queryFn:()=>desktop('deps_rows',{offset:page*100,limit:100,query:search,orphans:filter==='orphans',config_only:filter==='config'})})
  const details = useQuery({queryKey:['dependency',dependencies.generation,id],enabled:!!id&&!dependencies.busy,queryFn:()=>desktop('deps_details',{id})})
  const latest = dependencies.result?.residues?.token
  const residues = useQuery({queryKey:['residues',latest],enabled:!!latest,queryFn:()=>desktop('deps_residues')})
  const currentResidues = residueUpdate?.token===latest ? residueUpdate : residues.data
  const row = details.data
  function select(next:string) {setId(next);setMode('remove');setForm(null)}
  return <>
    <Panel title="卸载与残留">
      <div className="row">
        <button disabled={busy||dependencies.busy} onClick={()=>void run(async()=>{await desktop('deps_scan');setPage(0);select('')})}>读取 APT 与便携登记</button>
        <button onClick={()=>setForm('add')}>登记便携应用</button>
        <input aria-label="搜索软件包" placeholder="搜索软件包" value={search} onChange={(event)=>{setSearch(event.target.value);setPage(0)}}/>
        <select aria-label="依赖筛选" value={filter} onChange={(event)=>{setFilter(event.target.value);setPage(0);select('')}}>
          <option value="all">全部项目</option><option value="orphans">孤儿候选</option><option value="config">已卸载 · 残留配置</option>
        </select>
      </div>
      <p role="status">{message||dependencies.stage}</p><ErrorNotice error={(!plan&&error)||rows.error||details.error||residues.error||dependencies.error}/>
      {dependencies.errors?.map((text,index)=><p className="warning" key={index}>{text}</p>)}
      <div className="columns">
        <div><VirtualRows label="已登记软件与便携清单" rows={rows.data?.rows??[]} render={(item)=><button className="truncate text-left" aria-pressed={id===item.id} onClick={()=>select(item.id)}>
          {item.name} · {item.source}{item.orphan?' · 孤儿候选':''}{item.config_only?' · 仅剩配置':''}</button>}/>
          <Pagination result={rows.data} page={page} change={setPage}/></div>
        <div>{row && <>
          <h3>{row.name} · {row.source}</h3>
          <ul className="stack" aria-label="软件包依赖树">
            {([{label:'依赖',entries:row.dependencies},{label:'被依赖',entries:row.reverse_dependencies}]).map(({label,entries})=>
              <li key={label}><details open><summary>{label}</summary><ul className="list-disc pl-6">
                {entries.map((item)=><li key={item.id}><button onClick={()=>select(item.id)}>{item.name}</button></li>)}
                {!entries.length&&<li className="muted">暂无已知关系</li>}</ul></details></li>)}
          </ul>
          {row.source==='Portable' ? <div className="row">
            <button onClick={()=>setForm('edit')}>编辑关系</button>
            <button disabled={busy} onClick={()=>void run(async()=>{await desktop('portable_keep',{id:row.id,keep:!row.keep})})}>{row.keep?'取消保留':'手动保留'}</button>
            <button disabled={busy||row.present===false} onClick={()=>void run(async()=>setPlan({kind:'portable',value:await desktop('portable_preview',{id:row.id})}))}>预览目录回收</button>
          </div> : <div className="row">
            <select aria-label="卸载方式" value={row.config_only?'purge':mode} disabled={row.config_only} onChange={(event)=>setMode(event.target.value==='purge'?'purge':'remove')}>
              <option value="remove">remove · 普通卸载</option><option value="purge">purge · 清除登记配置或用户数据</option></select>
            <button disabled={busy||!row.uninstall_available} onClick={()=>void run(async()=>{
              const selectedMode=row.config_only?'purge':mode
              setPlan({kind:'manager',mode:selectedMode,value:await desktop('deps_preview',{ids:[row.id],purge:selectedMode==='purge'})})
            })}>模拟卸载</button>
          </div>}
        </>}</div>
      </div>
    </Panel>
    {form && <PortableForm key={form+id} options={rows.data?.rows??[]} busy={busy} row={form==='edit'?row:undefined} cancel={()=>setForm(null)} save={(data)=>void run(async()=>{
      const result=await desktop('portable_register',data);select(result.id);setMessage('已保存便携登记')
    })}/>}
    {plan && <Confirm title={plan.kind==='manager'?(plan.value.source??'APT')+' '+plan.mode+' 确认':'便携目录回收确认'}
      confirm={plan.kind==='manager'?'确认执行 '+plan.mode:'确认移入应用回收站'} busy={busy} close={()=>setPlan(null)} onConfirm={()=>void run(async()=>{
        const result: {message?:string; error?:string; residues?:Residues}=plan.kind==='manager'
          ? await desktop('deps_uninstall',{token:plan.value.token,confirmed:true})
          : await desktop('vault_recycle',{token:plan.value.token,confirmed:true})
        setPlan(null)
        if (!result.error) select('')
        if (plan.kind==="manager") setResidueUpdate(result.residues??null)
        setMessage(result.error||result.message||'操作完成')
      })}>
      {plan.kind==='manager' ? <>
        <p>{plan.value.message} {plan.value.permission}</p>
        {plan.mode==='purge' && <p className="warning">清除模式会永久移除该包管理器负责的配置或数据。</p>}
        {plan.value.notes?.map((note,index)=><p className="muted" key={index}>{note}</p>)}
        {!!plan.value.registered_files?.length && <details>
          <summary>登记路径（{plan.value.registered_files.length} 项）</summary>
          <VirtualRows label="包管理器登记路径" rows={plan.value.registered_files} height={210} render={(item)=><div>
            <span className="truncate max-w-[45vw]" title={item.path}>{item.path}</span><br/>
            <span className="muted">{item.package} · {item.kind==='conffile'?'登记配置':'包管理器处理'}</span>
          </div>}/>
          {!plan.value.file_list_complete && <p className="muted">清单可能不完整。</p>}
        </details>}
        <ul className="confirm-list">{plan.value.changes?.map((change,index)=><li key={index}>{change}</li>)}</ul>
        <p>{plan.value.affected?.map((item)=>item.name).join('、')}</p>
      </> : <ul className="confirm-list">{plan.value.files.map((item)=><li key={item.path}>{item.path}</li>)}</ul>}
      <ErrorNotice error={error}/>
    </Confirm>}
    {currentResidues && <ResiduePanel key={currentResidues.token} residues={currentResidues} update={setResidueUpdate}/>}
  </>
}

export function AppsPage() {
  const [tab,setTab] = useState('manage')
  return <><h1>应用清理</h1><nav className="row" aria-label="应用工具">
    <button aria-pressed={tab==='manage'} onClick={()=>setTab('manage')}>卸载与残留</button>
    <button aria-pressed={tab==='scan'} onClick={()=>setTab('scan')}>应用扫描</button>
  </nav>{tab==='scan'?<AppScan/>:<DependencyPanel/>}</>
}
