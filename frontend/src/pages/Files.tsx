import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef, OnChangeFn, SortingState } from '@tanstack/react-table'
import { useLocation, useNavigate, useParams } from 'react-router'
import { Archive, CheckCircle2, ChevronRight, Info, TriangleAlert, Trash2 } from 'lucide-react'
import { AiPanel } from '../components/AiPanel'
import { Confirm, ErrorNotice, Pagination, Panel, useDesktop, useOperation } from '../components/ui'
import type { Calls, FileAi, FileRow, Preview, Workspace } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop, pickFolder } from '../lib/tauri'
import { PythonEnvironments } from './PythonEnvironments'
import { DirectoryPanel } from './Directories'
import { CleanupTable, ResultMetrics, ScanProgress, ScanSettings } from './CleanupLayout'
import './cleanup.css'

const titles = {cleanup:'分类清理', large:'大文件清理', duplicates:'重复文件清理', matrix:'空间矩阵分析', ai:'AI 资产'}
const risks: Record<string, string> = {low:'低风险', medium:'中风险', high:'高风险 · 仅查看'}

function FileWorkspace({workspace, aiOnly = false, scanPath}: {workspace:Workspace; aiOnly?:boolean; scanPath?:string}) {
  const {state, boot} = useDesktop()
  const navigate = useNavigate()
  const current = state.files.workspaces[workspace]
  const {run,busy,error} = useOperation()
  const [roots,setRoots] = useState(()=>[...new Set([boot.home, ...current.roots].filter(Boolean))])
  const [included,setIncluded] = useState(scanPath ? [] : current.roots.length ? current.roots : boot.home ? [boot.home] : [])
  const [suggestedPath,setSuggestedPath] = useState(scanPath??'')
  const scanRoots = [...new Set([...included,...(suggestedPath.trim() ? [suggestedPath.trim()] : [])])]
  const [scope,setScope] = useState('')
  const [group,setGroup] = useState('')
  const [search,setSearch] = useState('')
  const [risk,setRisk] = useState('')
  const [minimum,setMinimum] = useState((workspace==='large'?50:1)*1024**2)
  const [page,setPage] = useState(0)
  const [chosen,setChosen] = useState<Record<string,number>>({})
  const [sorting,setSorting] = useState<SortingState>([{id:'bytes',desc:true}])
  const [preview,setPreview] = useState<Preview|null>(null)
  const [reportOpen,setReportOpen] = useState(false)
  const [message,setMessage] = useState('')
  const [relative,setRelative] = useState('')
  const [ai,setAi] = useState<FileAi|null>(null)
  const [keepRule,setKeepRule] = useState<'oldest'|'newest'|'shallowest'>('shallowest')
  const category = aiOnly ? 'ai' : ''
  const params = {workspace,tool:workspace,scope}
  const filters = {query:search,category,risk,minimum:workspace==='large'||workspace==='duplicates'?minimum:0}
  const revision = [current.generation,current.duplicates.job,current.duplicates.complete]
  const running = current.busy || current.duplicates.busy
  const enabled = current.generation>0 && !running
  const groups = useQuery({queryKey:['file-groups',params,revision,filters],
    enabled:enabled&&workspace!=='matrix',queryFn:()=>desktop('file_groups',{...params,...filters})})
  const activeGroup = groups.data?.find((value)=>value.id===group)
  const sort = sorting[0]
  const rows = useQuery({queryKey:['file-rows',params,revision,group,filters,page,sort],
    enabled:enabled&&workspace!=='matrix',queryFn:()=>desktop('file_rows',{...params,...filters,group,limit:100,offset:page*100,sort:sort.id,descending:sort.desc})})
  const matrix = useQuery({queryKey:['matrix',params,current.generation,relative],
    enabled:enabled&&workspace==='matrix',queryFn:()=>desktop('matrix',{workspace,scope,relative})})
  const reports = useQuery({queryKey:['reports',workspace,current.generation,current.duplicates.job],
    enabled:reportOpen,queryFn:()=>desktop('reports',{workspace})})

  function resetResults() {setChosen({});setPage(0);setAi(null)}
  function changeFilters() {setGroup('');resetResults()}
  function openPreview(ids:Calls['cleanup_preview'][0]['ids']) {
    return run(async()=>setPreview(await desktop('cleanup_preview',{workspace,tool:workspace,ids})))
  }
  const onSortingChange: OnChangeFn<SortingState> = (update) => {setSorting(update);setPage(0)}
  const shown = rows.data?.rows ?? []
  const available = shown.filter((row)=>!row.readonly)
  const allSelected = available.length > 0 && available.every((row)=>Object.hasOwn(chosen,row.id))
  function selectRows(items: FileRow[], checked: boolean) {
    setChosen((values)=>{
      const selected = {...values}
      for (const item of items) {
        if (checked) selected[item.id] = item.bytes
        else delete selected[item.id]
      }
      return selected
    })
  }

  const columns: ColumnDef<FileRow>[] = [
    {id:'selection',header:()=> <input type="checkbox" aria-label="选择本页可回收文件" checked={allSelected}
      disabled={!available.length||busy} onChange={(event)=>selectRows(available,event.target.checked)}/>,
      cell:({row:{original}})=> <input type="checkbox" aria-label={'选择 '+original.name} disabled={original.readonly||busy}
        checked={Object.hasOwn(chosen,original.id)} onChange={(event)=>selectRows([original],event.target.checked)}/>},
    {accessorKey:'name',header:'名称',cell:({row:{original}})=><strong className="scan-ellipsis" title={original.name}>{original.name}</strong>},
    {accessorKey:'path',header:'路径',cell:({row:{original}})=><span className="scan-ellipsis scan-muted" title={original.path}>{original.path}</span>},
    {accessorKey:'bytes',header:'大小',cell:({row:{original}})=>formatBytes(original.bytes)},
    {accessorKey:'group',header:'类型',cell:({row:{original}})=><span className="scan-ellipsis" title={original.reason}>{groups.data?.find((item)=>item.id===original.group)?.name ?? '—'}</span>},
    {accessorKey:'risk',header:'风险',cell:({row:{original}})=><span className={'scan-tag scan-'+original.risk} title={original.reason}>{risks[original.risk] ?? original.risk}</span>},
    {id:'actions',header:'操作',cell:({row:{original}})=><button className="scan-icon" aria-label={'AI 解读 '+original.name}
      type="button" title="AI 解读" onClick={()=>setAi({...params,id:original.id})}><Info size={15}/></button>},
  ]
  const candidates = groups.data ?? []
  const summaryGroups = activeGroup ? [activeGroup] : candidates
  const totalBytes = summaryGroups.reduce((sum,item)=>sum+item.bytes,0)
  const recommendationBytes = candidates.filter((item)=>item.recommended).reduce((sum,item)=>sum+item.bytes,0)
  const selected = Object.keys(chosen)
  const minimumControl = (workspace==='large'||workspace==='duplicates')&&
    <label>最小文件 <select aria-label="最小文件大小" value={minimum} disabled={running} onChange={(event)=>{setMinimum(Number(event.target.value));changeFilters()}}>
      {(workspace==='duplicates'?[512000,1048576,52428800,209715200]:[1,10,50,100,500].map((size)=>size*1024**2))
        .map((size)=><option value={size} key={size}>≥ {formatBytes(size)}</option>)}
    </select></label>

  return <div className="scan-workspace">
    <div className="scan-heading"><h1>{titles[aiOnly?'ai':workspace]}</h1>
      {workspace !== 'matrix' && <button aria-pressed={reportOpen} onClick={()=>setReportOpen(!reportOpen)}><Archive size={15}/>查看回收报告</button>}
    </div>
    <ScanSettings home={boot.home} roots={roots} included={included} scanEnabled={scanRoots.length>0} busy={busy} running={running}
      stopping={current.status.startsWith('正在停止')}
      toggle={(path)=>setIncluded((values)=>values.includes(path)?values.filter((value)=>value!==path):[...values,path])}
      add={()=>void run(async()=>{
        const path=await pickFolder()
        if(typeof path==='string') {
          setRoots((values)=>[...new Set([...values,path])])
          setIncluded((values)=>[...new Set([...values,path])])
        }
      })}
      start={()=>void run(async()=>{
        await desktop('scan',{workspace,roots:scanRoots,kind:'folder',minimum})
        changeFilters();setScope('');setRelative('');setMessage('')
      })}
      stop={()=>void run(async()=>{
        if(current.duplicates.busy) await desktop('duplicates_cancel',{workspace})
        else await desktop('scan_cancel',{workspace})
      })}>
      {scanPath && <label>建议目录 <input value={suggestedPath} disabled={running}
        onChange={(event)=>setSuggestedPath(event.target.value)}/></label>}
      {minimumControl}
    </ScanSettings>
    <ScanProgress status={current.duplicates.message||current.status} message={message} active={running}
      stage={current.duplicates.busy?current.duplicates.stage:current.progress?.stage}
      done={current.duplicates.busy?current.duplicates.done??0:current.progress?.done??0}
      total={current.duplicates.busy?current.duplicates.total:current.progress?.total}
      skipped={current.progress?.skipped??0} errors={current.errors}
      incomplete={enabled && current.metrics?.completed===false}/>
    <ErrorNotice error={!preview&&(error||rows.error||groups.error||matrix.error)}/>
    {workspace==='matrix' ? <section className="scan-card scan-results">
      <div className="scan-section-head"><h2>空间分布</h2>
        <select aria-label="扫描范围" value={scope} onChange={(event)=>{setScope(event.target.value);setRelative('')}}>
          <option value="">全部扫描位置</option>{current.roots.map((path)=><option key={path}>{path}</option>)}
        </select>
      </div>
      {matrix.data ? <div className="stack">
        <div className="row">{matrix.data.relative && <button onClick={()=>setRelative(matrix.data!.parent)}>返回上一级</button>}<strong>{matrix.data.path}</strong></div>
        <div className="scan-matrix" aria-label="空间矩阵">{matrix.data.nodes.map((node,index)=>
          <button key={node.id||index} title={node.name+' · '+formatBytes(node.bytes)} className="scan-ellipsis" disabled={!node.directory}
            style={{flexGrow:Math.max(1,Math.min(50,node.bytes / Math.max(1,matrix.data!.nodes[0]?.bytes)*50))}}
            onClick={()=>setRelative(node.relative)}>{node.name} · {formatBytes(node.bytes)}</button>)}</div>
      </div> : <div className="scan-empty">{running?'正在扫描…':'暂无结果'}</div>}
    </section> : <>
      <div className="scan-results-grid">
        <section className="scan-card scan-results">
          <div className="scan-section-head"><h2>扫描结果</h2><span className="scan-muted">{rows.data?.total.toLocaleString() ?? 0} 项</span></div>
          <div className="scan-filters">
            <input type="search" aria-label="搜索文件" placeholder="搜索名称或路径" value={search} onChange={(event)=>{setSearch(event.target.value);changeFilters()}}/>
            <select aria-label="扫描范围" value={scope} onChange={(event)=>{setScope(event.target.value);changeFilters()}}>
              <option value="">全部位置</option>{current.roots.map((path)=><option key={path}>{path}</option>)}
            </select>
            <select aria-label="结果分组" value={group} onChange={(event)=>{setGroup(event.target.value);resetResults()}}>
              <option value="">全部类型</option>{candidates.map((item)=><option key={item.id} value={item.id}>{item.name} · {item.count} 项</option>)}
            </select>
            <select aria-label="风险等级" value={risk} onChange={(event)=>{setRisk(event.target.value);changeFilters()}}>
              <option value="">全部风险</option>{Object.entries(risks).map(([value,label])=><option key={value} value={value}>{label}</option>)}
            </select>
            {workspace==='duplicates'&&<button disabled={!enabled||busy} onClick={()=>void run(async()=>{
              await desktop('duplicates',{workspace,scope,minimum});changeFilters();setMessage('')
            })}>重新查重</button>}
          </div>
          <CleanupTable rows={shown} columns={columns} sorting={sorting} onSortingChange={onSortingChange}
            empty={running||rows.isFetching?'正在读取结果…':current.generation?'暂无匹配结果':'请选择位置并开始扫描'}/>
          <div className="scan-list-footer">
            <Pagination result={rows.data} page={page} change={setPage}/>
            <span>结果占用 <strong>{formatBytes(totalBytes)}</strong></span>
          </div>
        </section>
        <aside className="scan-card scan-recommendations" aria-label="清理建议">
          <h2>清理建议</h2>
          <div className="scan-advice"><CheckCircle2 size={17}/><div><span>推荐项占用</span><strong>{formatBytes(recommendationBytes)}</strong></div></div>
          {workspace==='cleanup'&&!aiOnly && <button disabled={!enabled||busy||!candidates.some((item)=>item.recommended)}
            onClick={()=>void openPreview({...filters,recommended:true,scope})}>预览推荐项<ChevronRight size={15}/></button>}
          <div className="scan-advice"><TriangleAlert size={17}/><div><span>风险提示</span><strong>{aiOnly?'模型与权重 · 仅查看':'高风险项目仅查看'}</strong></div></div>
          {activeGroup && <>
            <div className="scan-advice"><Info size={17}/><div><span>{activeGroup.name}</span><p>{activeGroup.reason}</p></div></div>
            {activeGroup.keep_suggestions && <label>保留建议 <select value={keepRule} onChange={(event)=>setKeepRule(event.target.value as typeof keepRule)}>
              <option value="shallowest">路径最浅</option><option value="oldest">最旧</option><option value="newest">最新</option>
            </select><span className="scan-ellipsis" title={activeGroup.keep_suggestions[keepRule]}>{activeGroup.keep_suggestions[keepRule]}</span></label>}
            <button disabled={busy||!enabled||activeGroup.risk==='high'} onClick={()=>void openPreview({
              ...filters,groups:[group],scope,keep:workspace==='duplicates'?keepRule:undefined
            })}>预览分组回收</button>
            <button onClick={()=>setAi({...params,group})}>解读分组</button>
          </>}
        </aside>
      </div>
      <ResultMetrics count={selected.length} bytes={Object.values(chosen).reduce((sum,bytes)=>sum+bytes,0)}>
        <button className="primary" disabled={!selected.length||busy||!enabled} onClick={()=>void openPreview(selected)}
          aria-label="预览回收"><Trash2 size={15}/>移入回收站</button>
        <button onClick={()=>navigate('/files/vault')}>应用回收站</button>
      </ResultMetrics>
    </>}
    {ai && <><button disabled={busy} onClick={()=>void run(async()=>{if(state.ai.busy) await desktop('ai_cancel');setAi(null)})}>关闭解读</button><AiPanel key={'id' in ai?ai.id:ai.group} file={ai}/></>}
    {reportOpen && <Panel title="最近 20 次回收报告">
      <ErrorNotice error={reports.error}/>
      {!reports.data?.length && <p className="muted">暂无报告</p>}
      {reports.data?.slice(0,20).map((report)=><details key={report.timestamp} open={reports.data?.length===1}>
        <summary>{new Date(report.timestamp*1000).toLocaleString()} · {report.message}</summary>
        <p>已回收 {formatBytes(report.bytes)} · 成功 {report.success} · 跳过 {report.skipped} · 失败 {report.failed}</p>
        {report.results.map((item)=><p key={item.path}>{item.path} · {item.state} · {item.message}</p>)}
      </details>)}
    </Panel>}
    {preview && <Confirm title="清理预览" confirm="确认回收" busy={busy} required={preview.medium} close={()=>setPreview(null)} onConfirm={()=>void run(async()=>{
      const report=await desktop('cleanup_execute',{workspace,token:preview.token,confirm_medium:preview.medium})
      setMessage(report.message);setPreview(null);resetResults()
    })}>
      <p>同分区回收通常不会立即释放空间。</p>
      <p>{preview.count} 项 · {formatBytes(preview.bytes)}{preview.medium?' · 包含中风险文件，请单独确认':''}</p>
      <ul className="confirm-list">{preview.files.map((item)=><li key={item.path}>{item.path}</li>)}</ul>
      {preview.files.length<preview.count && <p>此处显示前 {preview.files.length} 项。</p>}
      {preview.notes.map((item)=><p key={item.name+item.reason}>{item.name} · {item.reason}</p>)}
      <ErrorNotice error={error}/>
    </Confirm>}
  </div>
}

export function FilesPage() {
  const {tool} = useParams()
  const location = useLocation()
  const scanPath = location.state?.scanPath as string | undefined
  if(tool==='python') return <PythonEnvironments/>
  if(tool==='quota'||tool==='vault') return <DirectoryPanel key={tool} mode={tool}/>
  const workspace = tool==='large'||tool==='duplicates'||tool==='matrix'?tool:'cleanup'
  return <FileWorkspace key={scanPath ? location.key : tool??'cleanup'} workspace={workspace} aiOnly={tool==='ai'} scanPath={scanPath}/>
}
