import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { keepPreviousData, queryOptions, useQueries, useQuery } from '@tanstack/react-query'
import { ArrowUp, ChevronsDownUp, ChevronsUpDown, Cpu, SlidersHorizontal, Sparkles, Square } from 'lucide-react'
import { useLocation, useSearchParams } from 'react-router'
import { AdvancedOptions } from '../components/AdvancedOptions'
import { AiDrawer, AiRowButton } from '../components/AiPanel'
import { EmptyState } from '../components/EmptyState'
import { InfoTip } from '../components/InfoTip'
import { PathCopy } from '../components/PathCopy'
import { Sparkline } from '../components/Sparkline'
import { StatusBadge } from '../components/StatusBadge'
import { Confirm, ErrorNotice, Pagination, useDesktop, useOperation, VirtualRows } from '../components/ui'
import type { AiAction, Fields, Key, Selected } from '../lib/contracts'
import { desktop } from '../lib/tauri'
import { sameProcess } from '../lib/aiReport'
import { useProcessView } from '../lib/store'
import { formatBytes } from '../lib/format'
import { PressurePanel } from './PressurePanel'
import { CgroupHelp, LimitDrawer, RuleDrawer, type LimitTarget } from './ProcessLimits'
import './Memory.css'

const BlockTrace = lazy(()=>import('./BlockTrace').then(m=>({default:m.BlockTrace})))
const PerformanceChart = lazy(()=>import('../components/PerformanceChart'))
const TraceTerminal = lazy(()=>import('../components/TraceTerminal'))

const trends = {rss:'RSS',cpu_percent:'CPU',read_bps:'读取',write_bps:'写入'}
const memoryMetrics = {rss:'驻留内存 RSS',uss:'私有驻留 USS',pss:'按比例分摊 PSS',anonymous:'匿名内存',file_pss:'文件映射 PSS',shared_pss:'共享 PSS',swap:'交换区'}
type Trend = keyof typeof trends
type Target = Pick<Selected,'key'|'name'> & {icon?:string;rss?:number|null}
type Selection = {key:Key; name?:string; limit?:boolean; fromLink?:boolean; switchFrom?:Key}

function metricValue(name:Trend,value?:number|null) {
  if(value==null) return '—'
  if(name==='cpu_percent') return value.toFixed(1)+'%'
  return formatBytes(value)+(name.endsWith('_bps')?'/s':'')
}

function ProcessIdentity({process}: {process:Selected}) {
  const {state:{control}} = useDesktop('control')
  const managed = control.managed.find(item=>item.active && item.key.join(':')===process.key.join(':'))
  const {details,key} = process
  const line = useQuery({queryKey:['process-command-line',key],queryFn:()=>desktop('process_command_line',{key}),gcTime:0,retry:false})
  return <dl className="memory-data memory-technical">
    <div><dt>PID</dt><dd>{key[0]}</dd></div>
    <div><dt>创建时间</dt><dd>{new Date(key[1]*1000).toLocaleString()}</dd></div>
    {details?.status && <div><dt>状态</dt><dd>{String(details.status)}</dd></div>}
    {details?.parent_pid!=null && <div><dt>父进程</dt><dd>{details.parent_name} · PID {details.parent_pid}</dd></div>}
    {typeof details?.path==='string' && <div><dt>可执行文件</dt><dd><PathCopy path={details.path}/></dd></div>}
    {managed?.native?.group && <div><dt>cgroup</dt><dd><PathCopy path={managed.native.group}/></dd></div>}
    <div><dt>命令行</dt><dd>{line.isPending?'读取中…':line.error?<ErrorNotice error={line.error}/>:line.data || '不可读'}</dd></div>
    {managed?.error && <div><dt>限额异常</dt><dd className="warning">{managed.error}</dd></div>}
  </dl>
}

function ResourceTrends({process}: {process:Selected}) {
  const [metric,setMetric] = useState<Trend>('rss')
  const {report} = process
  const points = report?.curves[metric]??[]
  return <>
    <div className="memory-trend" role="group" aria-label="趋势指标">
      {(Object.keys(trends) as Trend[]).map(name=>{
        const value = report?.metrics[name]??(name==='rss'?process.rss:null)
        const curve = report?.curves[name]
        return <button key={name} type="button" aria-pressed={metric===name} onClick={()=>setMetric(name)}>
          <span>{trends[name]}</span>
          <strong>{metricValue(name,value)}</strong>
          <Sparkline label={trends[name]+'趋势'} values={curve?.length?curve.map(point=>point[1]):[value]}/>
        </button>
      })}
    </div>
    <div className="memory-chart-heading">
      <h3>{trends[metric]} 趋势</h3>
      <InfoTip label="资源趋势说明">横轴为样本相对时间（秒）。CPU 按整机逻辑核心总量折算，读写速率来自进程 I/O 计数器的相邻样本。</InfoTip>
    </div>
    {points.filter(point=>point[1]!=null).length>1
      ? <Suspense fallback={<p role="status">加载图表…</p>}><PerformanceChart points={points} metric={metric}/></Suspense>
      : <p className="memory-chart-pending">等待更多有效样本</p>}
    {!!report?.findings?.length && <AdvancedOptions title={'采样发现 · '+report.findings.length}>
      {report.findings.map((item,index)=><p key={index}><strong>{item.title}</strong>　{item.evidence}</p>)}
    </AdvancedOptions>}
  </>
}

function ResourceTable({rows,kind}: {rows:Fields[]; kind:'内存映射'|'线程'|'打开文件'}) {
  const threads = kind==='线程'
  const mappings = kind==='内存映射'
  const labels = threads?['TID','CPU','用户态 (s)','内核态 (s)']:mappings?['路径','RSS','PSS']:['路径','FD','模式','偏移']
  const fixed = (value:unknown,digits:number,unit='')=>typeof value==='number'?value.toFixed(digits)+unit:'—'
  if (!rows.length) return <EmptyState title={'暂无'+kind+'样本'}/>
  return <div className="memory-table-scroll" role="region" aria-label={kind} tabIndex={0}>
    <table className="memory-table">
      <thead><tr>{labels.map(label=><th scope="col" key={label}>{label}</th>)}</tr></thead>
      <tbody>{rows.map((row,i)=><tr key={i}>
        {threads ? <>
          <th scope="row">{row.tid}</th><td>{fixed(row.cpu_percent,1,'%')}</td>
          <td>{fixed(row.user_seconds,2)}</td><td>{fixed(row.system_seconds,2)}</td>
        </> : <>
          <th scope="row" className="memory-path"><PathCopy path={String(row.path??'')}/></th>
          {mappings ? <><td>{formatBytes(typeof row.rss==='number'?row.rss:null)}</td><td>{formatBytes(typeof row.pss==='number'?row.pss:null)}</td></>
            : <><td>{row.fd??'—'}</td><td>{row.mode??'—'}</td><td>{row.position??'—'}</td></>}
        </>}
      </tr>)}</tbody>
    </table>
  </div>
}

function MemoryBreakdown({process}: {process:Selected}) {
  const {report} = process
  const [mappings,setMappings] = useState(false)
  return <>
    <div className="memory-inline">
      <h3>内存构成</h3>
      <InfoTip label="内存指标定义">RSS 是常驻物理内存，USS 是独占部分，PSS 按比例分摊共享内存。这些统计口径存在重叠，不能直接相加。</InfoTip>
    </div>
    <dl className="memory-data">
      {Object.entries(memoryMetrics).map(([name,label])=><div key={name}>
        <dt>{label}</dt><dd>{formatBytes(report?.metrics[name]??(name==='rss'?process.rss:null))}</dd>
      </div>)}
    </dl>
    <AdvancedOptions title="内存映射" onToggle={setMappings}>
      {mappings && <ResourceTable rows={report?.mappings??[]} kind="内存映射"/>}
    </AdvancedOptions>
  </>
}

function OpenFiles({process}: {process:Selected}) {
  const {trace,report} = process
  const {run,busy,error} = useOperation()
  const [showLog,setShowLog] = useState(false)
  return <>
    <div className="memory-inline">
      <h3>打开文件</h3>
      <span className="muted">描述符 / 句柄 {report?.metrics.resources??'—'}</span>
      <InfoTip label="打开文件说明">列出可读的文件样本，最多展示 200 条。文件描述符或句柄还可能指向套接字等其他资源。</InfoTip>
    </div>
    <ResourceTable rows={report?.open_files??[]} kind="打开文件"/>
    <div className="memory-inline">
      <h3>文件调用跟踪</h3>
      <button type="button" disabled={busy} onClick={()=>void run(async()=>{await desktop('process_trace',{key:process.key,enabled:!trace?.active})})}>
        {trace?.active?'停止跟踪':'开始跟踪'}
      </button>
    </div>
    <ErrorNotice error={error}/>
    {trace?.status && <p className={trace.permission_denied?'warning':'muted'} role="status">{trace.status}</p>}
    <AdvancedOptions title={'调用日志 · '+(trace?.events.length??0)} onToggle={setShowLog}>
      {showLog && <div className="memory-terminal"><Suspense fallback={<p>加载跟踪…</p>}><TraceTerminal events={trace?.events??[]}/></Suspense></div>}
    </AdvancedOptions>
  </>
}

const tabs = ['概览','内存','线程','文件','I/O'] as const
type Tab = typeof tabs[number]

function ProcessDetails({process,onLimit}: {process:Selected; onLimit:(target:LimitTarget)=>void}) {
  const {boot,state:{control}} = useDesktop('control')
  const {run,busy,error} = useOperation()
  const [stop,setStop] = useState(false)
  const [message,setMessage] = useState('')
  const [tab,setTab] = useState<Tab>('概览')
  const [visitedIo,setVisitedIo] = useState(false)
  const [identity,setIdentity] = useState(false)
  const [aiOpen,setAiOpen] = useState(false)
  const id = useId()
  const {report,key,name,trace,block_trace} = process
  const managed = control.managed.find(item=>item.active && item.key.join(':')===key.join(':'))
  const linux = boot.platform==='Linux'
  function show(next:Tab) {
    setTab(next)
    if (next==='I/O') setVisitedIo(true)
  }
  function navigate(event:KeyboardEvent<HTMLButtonElement>,i:number) {
    const destination = {ArrowLeft:(i+tabs.length-1)%tabs.length,ArrowRight:(i+1)%tabs.length,Home:0,End:tabs.length-1}[event.key]
    if (destination===undefined) return
    event.preventDefault()
    show(tabs[destination])
    document.getElementById(id+'-tab-'+destination)?.focus()
  }
  return <section className="memory-resource" aria-label="资源明细">
    <div className="memory-selected">
      <h2 title={name}>{name}</h2>
      {managed && <StatusBadge tone="info">{managed.rule?'规则限额':'临时限额'}</StatusBadge>}
      {trace?.active && <button type="button" onClick={()=>show('文件')}>文件跟踪中</button>}
      {(block_trace?.active||block_trace?.stopping) && <button type="button" onClick={()=>show('I/O')}>块追踪中</button>}
      <div className="memory-actions">
        <button type="button" className="memory-icon" aria-label="设置限额" title="设置限额" aria-haspopup="dialog"
          onClick={()=>onLimit({key,name})}><SlidersHorizontal size={16} aria-hidden="true"/></button>
        <button type="button" className="memory-icon" aria-label="AI 分析" title="AI 分析" aria-haspopup="dialog"
          onClick={()=>setAiOpen(true)}><Sparkles size={16} aria-hidden="true"/></button>
        <button type="button" className="memory-icon memory-stop" aria-label="结束进程" title="结束进程" aria-haspopup="dialog"
          onClick={()=>setStop(true)} disabled={busy || key[0]===1}><Square size={14} aria-hidden="true"/></button>
      </div>
    </div>
    {(message||process.message) && <p role="status">{message||process.message}</p>}
    <ErrorNotice error={!stop && error}/>
    {stop && <Confirm title={linux?'结束进程（SIGTERM）':'结束进程'} danger confirm={linux?'确认发送 SIGTERM':'确认结束'}
      close={()=>setStop(false)} busy={busy} onConfirm={()=>void run(async()=>{
        const result = await desktop('process_stop',{key,confirmed:true})
        setMessage(result.message)
        setStop(false)
      })}>
      <p>{name} · PID {key[0]} · 创建时间 {new Date(key[1]*1000).toLocaleString()}</p>
      <p>{linux?'仅向所选进程发送 SIGTERM。':'仅请求结束所选进程。'}操作前将核对 PID 和创建时间，使用当前用户权限。</p>
      <p className="warning">结束进程可能中断任务，导致未保存的数据丢失。</p>
      <ErrorNotice error={error}/>
    </Confirm>}
    <div role="tablist" aria-label="资源明细" className="memory-tabs">
      {tabs.map((item,i)=><button type="button" role="tab" id={id+'-tab-'+i} aria-selected={item===tab}
        aria-controls={id+'-panel'} tabIndex={item===tab?0:-1} key={item} onClick={()=>show(item)}
        onKeyDown={event=>navigate(event,i)}>{item}</button>)}
    </div>
    <div role="tabpanel" className="memory-tabpanel" id={id+'-panel'} aria-labelledby={id+'-tab-'+tabs.indexOf(tab)} tabIndex={0}>
      {tab==='概览' && <ResourceTrends process={process}/>}
      {tab==='内存' && <MemoryBreakdown process={process}/>}
      {tab==='线程' && <>
        <div className="memory-inline">
          <h3>线程 {report?.metrics.threads??'—'}</h3>
          <InfoTip label="线程统计说明">最多展示 CPU 使用率较高的 20 个线程，按单个逻辑核计算；需要两个有效的线程样本才能计算使用率。</InfoTip>
        </div>
        <ResourceTable rows={report?.threads??[]} kind="线程"/>
      </>}
      {tab==='文件' && <OpenFiles process={process}/>}
      {visitedIo && <div hidden={tab!=='I/O'}>
        {linux?<Suspense fallback={<p role="status">正在加载块追踪…</p>}>
          <BlockTrace process={process}/>
        </Suspense>:<EmptyState title="短时块追踪仅支持 Linux"/>}
      </div>}
    </div>
    <AdvancedOptions title="进程信息" onToggle={setIdentity}>
      {identity && <ProcessIdentity process={process}/>}
    </AdvancedOptions>
    {!!report?.errors?.length && <AdvancedOptions title={'部分指标不可用 · '+report.errors.length}>
      {report.errors.map((line,i)=><p key={i} className="warning">{line}</p>)}
    </AdvancedOptions>}
    {aiOpen && <AiDrawer subject={{kind:'process',key,name,rss:process.rss,report}} close={()=>setAiOpen(false)}/>}
  </section>
}

const ProcessList = memo(function ProcessList({selectedKey,focused,clearFocus,hasTrace,onLimit,onAnalysis,onSelect,onVerified}: {
  selectedKey?:Key; focused?:Key; clearFocus:()=>void; hasTrace:boolean; onLimit:(target:LimitTarget)=>void; onAnalysis:(target:Target)=>void;
  onSelect:()=>void; onVerified:(key:Key)=>void
}) {
  const {run,busy,error} = useOperation()
  const selectedId = selectedKey?.join(':')
  const [switchTo,setSwitchTo] = useState<Selection>()
  const [page,setPage] = useState(0)
  const [search,setQuery] = useState('')
  const query = focused?String(focused[0]):search
  const [sort,setSort] = useState('rss')
  const {tree,setTree} = useProcessView()
  const [expansion,setExpansion] = useState<{open:boolean; exceptions:Key[]}>({open:true,exceptions:[]})
  const treeOptions = tree ? {expand_tree:expansion.open,tree_exceptions:expansion.exceptions} : undefined
  const exceptions = new Set(expansion.exceptions.map(key=>key.join(':')))
  const isExpanded = (key:Key) => expansion.open!==exceptions.has(key.join(':'))
  function toggleBranch(key:Key) {
    const id = key.join(':')
    setExpansion(value=>({...value,exceptions:value.exceptions.some(item=>item.join(':')===id)
      ? value.exceptions.filter(item=>item.join(':')!==id) : [...value.exceptions,key]}))
  }
  function toggleAll(open:boolean) {
    setExpansion({open,exceptions:[]})
    setPage(0)
  }
  function view(asTree:boolean) {
    setTree(asTree)
    setPage(0)
  }
  function select({key,limit,switchFrom,fromLink}:Selection) {
    void run(async()=>{
      const target = await desktop('process_select',switchFrom?{key,switch_from:switchFrom}:{key})
      setSwitchTo(undefined)
      if (fromLink && sameProcess(key,target.key)) onVerified(target.key)
      if (limit) onLimit(target)
      else onSelect()
    })
  }
  function requestSelection(target:Selection) {
    if (hasTrace && selectedKey && target.key.join(':')!==selectedId) {
      setSwitchTo({...target,switchFrom:selectedKey})
    } else {
      select(target)
    }
  }
  const location = useLocation()
  const focus = useRef('')
  useEffect(()=>{
    if (!focused || focus.current===location.key) return
    focus.current = location.key
    setPage(0)
    requestSelection({key:focused,fromLink:true})
  },[focused,location.key,requestSelection])
  const processes = useQuery({queryKey:['processes',page,query,sort,tree,focused,treeOptions],refetchInterval:1000,
    placeholderData:keepPreviousData,
    queryFn:()=>desktop('process_rows',{offset:page*100,limit:100,query,sort,tree,key:focused,...treeOptions})})
  useEffect(()=>{
    if (processes.isPlaceholderData || !processes.data) return
    const lastPage = Math.max(0, Math.ceil(processes.data.total/100)-1)
    if (page>lastPage) setPage(lastPage)
  },[page,processes.data,processes.isPlaceholderData])
  const pageRows = processes.data?.rows
  // The backend handles filtering; hide collapsed descendants immediately while the next page is loading.
  const rows = tree ? pageRows?.filter(row=>row.ancestor_keys?.every(isExpanded)??true)??[] : pageRows??[]
  const batches = useMemo(()=>{
    // A rank change is not an identity change. Keep cache keys stable when RSS order changes.
    const keys = pageRows?.map(row=>row.key).sort((a,b)=>a[0]-b[0]||a[1]-b[1])??[]
    const groups:Key[][] = []
    for (let index=0; index<keys.length; index+=32) groups.push(keys.slice(index,index+32))
    return groups
  },[pageRows])
  const icons = useQueries({queries:batches.map(keys=>queryOptions({
    queryKey:['process-icons',keys],queryFn:()=>desktop('process_icons',{keys}),
    staleTime:Infinity,refetchInterval:query=>!query.state.error && query.state.data?.pending?750:false,
  }))})
  const processIcons = new Map(icons.flatMap(({data})=>
    Object.entries(data?.icons??{}).map(([key,src])=>[key.split(':').map(Number).join(':'),src] as const)))
  return <section className="memory-process" aria-label="进程浏览">
    <div className="memory-toolbar">
      <div className="memory-view" role="group" aria-label="进程视图">
        <button type="button" aria-pressed={!tree} onClick={()=>view(false)}>进程列表</button>
        <label data-checked={tree}><input type="checkbox" checked={tree} onChange={event=>view(event.target.checked)}/>进程树</label>
      </div>
      <input type="search" value={query} onChange={event=>{setQuery(event.target.value);clearFocus();setPage(0)}}
        placeholder="名称 / PID" aria-label="搜索进程或 PID"/>
      <select value={sort} onChange={event=>{setSort(event.target.value);setPage(0)}} aria-label="进程排序">
        <option value="rss">RSS</option><option value="pid">PID</option><option value="name">名称</option>
      </select>
      {tree && <div className="memory-branch-actions">
        <button type="button" className="memory-icon" title="全部展开" disabled={expansion.open && !expansion.exceptions.length} onClick={()=>toggleAll(true)}>
          <ChevronsUpDown size={15} aria-hidden="true"/><span className="sr-only">全部展开</span>
        </button>
        <button type="button" className="memory-icon" title="全部折叠" disabled={!expansion.open && !expansion.exceptions.length} onClick={()=>toggleAll(false)}>
          <ChevronsDownUp size={15} aria-hidden="true"/><span className="sr-only">全部折叠</span>
        </button>
      </div>}
    </div>
    <ErrorNotice error={(!switchTo && error)||processes.error}/>
    {processes.isPending ? <p role="status" className="muted">读取进程…</p>
      : !rows.length && !processes.isPlaceholderData ? <EmptyState title={query?'未找到匹配进程':'暂无进程样本'}>
        {query && <button type="button" onClick={()=>{setQuery('');clearFocus();setPage(0)}}>清除搜索</button>}
      </EmptyState>
      : <VirtualRows rows={rows} rowKey={row=>row.id} className="process-list" label="进程列表" height={520} rowHeight={50}
        header={<div className="process-list-layout process-head" aria-hidden="true">
          <div className="process-columns"><span>进程名称</span><span>内存 RSS</span></div><span>操作</span>
        </div>} render={row=>{
          const id = row.key.join(':')
          const expanded = isExpanded(row.key)
          const depth = Math.min(row.depth,4)
          const title = row.name+' · PID '+row.key[0]
          const target = {key:row.key,name:row.name}
          return <div className="process-list-layout process-list-item" style={{'--process-depth':tree ? depth : 0} as CSSProperties}>
            {tree && row.has_children && <button type="button" className="process-toggle" aria-expanded={expanded}
              title={expanded?'折叠':'展开'} aria-label={(expanded?'折叠':'展开')+' '+title}
              onClick={event=>{event.stopPropagation();toggleBranch(row.key)}}>{expanded?'▾':'▸'}</button>}
            <button type="button" disabled={busy} aria-pressed={id===selectedId} title={title}
              aria-label={title+' · '+formatBytes(row.rss)}
              onClick={()=>requestSelection(target)}
              className="process-columns process-row">
              <span className="process-name">
                {tree && <span className="process-tree-space" aria-hidden="true"/>}
                {processIcons.get(id) ? <img className="process-icon" src={processIcons.get(id)} alt=""/>
                  : <Cpu className="process-icon process-icon-default" aria-hidden="true"/>}
                <span className="process-label">{row.name}</span>
              </span>
              <span>{formatBytes(row.rss)}</span>
            </button>
            <div className="memory-row-actions">
              <button type="button" className="memory-icon" title="设置限额" aria-label={'设置限额 · '+title} aria-haspopup="dialog"
                disabled={busy} onClick={()=>id===selectedId?onLimit(target):requestSelection({...target,limit:true})}><SlidersHorizontal size={15} aria-hidden="true"/></button>
              <AiRowButton label="AI 分析与预测" target={title}
                aria-description="向 DeepSeek 发送进程采样、程序与选项名、cgroup 和系统压力摘要"
                onClick={()=>onAnalysis({...target,rss:row.rss,icon:processIcons.get(id)})}/>
            </div>
          </div>
        }}/>}
    <Pagination result={processes.data} page={page} change={setPage}/>
    {switchTo && <Confirm title="切换跟踪目标" confirm="停止并切换" danger busy={busy}
      close={()=>{if(switchTo.fromLink) clearFocus();setSwitchTo(undefined)}} onConfirm={()=>select(switchTo)}>
      <p>切换到 {switchTo.name && switchTo.name+' · '}PID {switchTo.key[0]} 将停止当前进程的跟踪，未导出的结果可能丢失。</p>
      <ErrorNotice error={error}/>
    </Confirm>}
  </section>
})

export function MemoryPage() {
  const {boot,state:{memory,control}} = useDesktop('memory','control')
  const [rulesOpen,setRulesOpen] = useState(false)
  const [analysis,setAnalysis] = useState<Target>()
  const [limit,setLimit] = useState<LimitTarget>()
  const location = useLocation()
  const applied = useRef('')
  const recommendation = location.state?.recommendation as AiAction | undefined
  const [verified,setVerified] = useState<{route:string;key:Key}>()
  const onVerified = useCallback((key:Key)=>setVerified({route:location.key,key}),[location.key])
  const [params] = useSearchParams()
  const [dismissed,setDismissed] = useState('')
  const clearFocus = useCallback(()=>setDismissed(location.key),[location.key])
  const focused = useMemo<Key|undefined>(()=>{
    const pid = Number(params.get('pid')), created = Number(params.get('created'))
    if (dismissed===location.key || !Number.isSafeInteger(pid) || pid<=0 || !Number.isFinite(created) || created<=0) return
    return [pid,created]
  },[dismissed,location.key,params])
  // A deep link may point at a recycled PID. Never expose the previous task's actions while selecting it.
  const current = memory.selected
  const selected = focused && current?.key.join(':')!==focused.join(':') ? null : current
  const hasTrace = !!(current?.trace?.active || current?.trace?.events.length || current?.block_trace?.active ||
    current?.block_trace?.stopping || current?.block_trace?.count)
  const ready = !focused || (verified?.route===location.key && sameProcess(focused,verified.key))
  const suggestion = ready && dismissed!==location.key && sameProcess(recommendation?.key,selected?.key) ? recommendation : undefined
  useEffect(()=>setAnalysis(undefined),[location.key])
  useEffect(()=>{
    if (location.key===applied.current) return
    if (!suggestion || !selected) return
    applied.current=location.key
    if (suggestion.kind!=='low_priority') setLimit({name:selected.name,key:selected.key,recommendation:suggestion})
  },[location.key,suggestion,selected])
  const details = useRef<HTMLDivElement>(null)
  const workbench = useRef<HTMLDivElement>(null)
  const reveal = useCallback(()=>{
    const node = details.current
    if (node && node.offsetLeft===workbench.current?.offsetLeft) node.scrollIntoView?.({block:'start'})
  },[])
  const caps = control.capabilities
  const limited = boot.platform==='Linux' && caps.reason && !(caps.cpu && caps.memory && caps.io)
  return <div className="memory-page" id="pressure-guard">
    <PressurePanel platform={boot.platform} memory={memory} guard={control.pressure_guard}
      reason={caps.memory?undefined:caps.reason} selectedName={selected?.name} selectedKey={selected?.key}
      onRules={()=>setRulesOpen(true)}
      recommendation={suggestion?.kind==='low_priority'&&selected ? {name:selected.name,id:location.key} :
        location.hash==='#pressure-guard'?{id:location.key}:undefined}/>
    {limited && <CgroupHelp/>}
    <div className="memory-columns" ref={workbench}>
      <ProcessList key={location.key} focused={focused} clearFocus={clearFocus} selectedKey={current?.key} hasTrace={hasTrace}
        onAnalysis={setAnalysis} onLimit={setLimit} onSelect={reveal} onVerified={onVerified}/>
      <div className="memory-detail" ref={details}>
        <button type="button" className="memory-back" onClick={()=>workbench.current?.scrollIntoView({block:'start'})}>
          <ArrowUp size={14} aria-hidden="true"/>返回进程列表
        </button>
        {selected ? <ProcessDetails key={location.key+selected.key.join(':')} process={selected} onLimit={setLimit}/>
          : <div className="memory-unselected">
            <h2>资源明细</h2>
            <EmptyState title="选择一个进程">查看资源趋势、线程和打开的文件</EmptyState>
          </div>}
      </div>
    </div>
    {analysis && <AiDrawer input={{mode:'process',key:analysis.key}} subject={{kind:'process',...analysis}}
      close={()=>setAnalysis(undefined)}/>}
    {rulesOpen && <RuleDrawer close={()=>setRulesOpen(false)}/>}
    {limit && <LimitDrawer target={limit} close={()=>setLimit(undefined)}/>}
  </div>
}
