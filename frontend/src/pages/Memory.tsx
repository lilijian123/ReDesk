import { CopyCommand } from '../components/CopyCommand'
import { lazy, Suspense, useState, useEffect, useRef, type CSSProperties, type FormEvent } from 'react'
import { keepPreviousData, queryOptions, useQueries, useQuery } from '@tanstack/react-query'
import { Cpu } from 'lucide-react'
import { useLocation, useSearchParams } from 'react-router'
import { Confirm, DataFields, ErrorNotice, Pagination, Panel, useDesktop, useOperation, VirtualRows } from '../components/ui'
import { AiDrawer, AiPanel, AiRowButton } from '../components/AiPanel'
import { desktop } from '../lib/tauri'
import { useProcessView } from '../lib/store'
import { formatBytes } from '../lib/format'
import type { AiAction, Key, Selected } from '../lib/contracts'
import { BlockTrace } from './BlockTrace'
import { PressurePanel } from './PressurePanel'
import type { LimitRule, LimitRuleDraft, ProcessLimits } from '../lib/tauri'

const PerformanceChart = lazy(()=>import('../components/PerformanceChart'))
const TraceTerminal = lazy(()=>import('../components/TraceTerminal'))

const metrics = {rss:'RSS',uss:'USS',pss:'PSS',anonymous:'匿名内存',file_pss:'文件映射 PSS',shared_pss:'共享 PSS',swap:'交换区',cpu_percent:'CPU（整机）',read_bps:'读取速率',write_bps:'写入速率',threads:'线程数',resources:'文件描述符'}
function metricValue(name:string,value?:number|null) {
  if(value==null) return '—'
  if (name==='cpu_percent') return value.toFixed(1)+'%'
  if (name==='threads'||name==='resources') return value.toLocaleString()
  return formatBytes(value)+(name.endsWith('_bps')?'/s':'')
}

const dimensions = {exe:'可执行文件路径',name:'进程名',cmdline:'命令行关键词'}
const MiB = 1024**2

function readLimits(values: FormData): ProcessLimits {
  const number = (name:string) => values.get(name) ? Number(values.get(name)) : undefined
  const bytes = (name:string) => values.get(name) ? Math.round(Number(values.get(name))*MiB) : undefined
  return {cpu_cores:number('cpu'),cpu_weight:number('weight'),memory_high:bytes('high'),memory_max:bytes('max'),
    device:String(values.get('device')||'')||undefined,read_bps:bytes('read'),write_bps:bytes('write'),
    memory_bytes:bytes('memory'),hard_memory:values.get('hard')==='on'}
}

function LimitFields({limits={},caps={cpu:true,memory:true,io:true},linux=true}: {
  limits?: ProcessLimits; caps?: {cpu?:boolean; memory?:boolean; io?:boolean}; linux?:boolean;
}) {
  const mib = (bytes?:number|null) => bytes==null ? undefined : bytes/MiB
  return <>
    <input type="number" name="cpu" aria-label="CPU 核心当量" placeholder="CPU 核心当量" min="0.01" step="0.01" disabled={!caps.cpu} defaultValue={limits.cpu_cores??undefined}/>
    {linux ? <>
    <input type="number" name="weight" aria-label="CPU 权重" placeholder="CPU 权重（1–10000）" min="1" max="10000" step="1" disabled={!caps.cpu} defaultValue={limits.cpu_weight??undefined}/>
    <input type="number" name="high" aria-label="内存软限额 MiB" placeholder="内存软限额 MiB" min="0.000001" step="any" disabled={!caps.memory} defaultValue={mib(limits.memory_high)}/>
    <input type="number" name="max" aria-label="内存硬限额 MiB" placeholder="内存硬限额 MiB" min="0.000001" step="any" disabled={!caps.memory} defaultValue={mib(limits.memory_max)}/>
    </> : <>
      <input type="number" name="memory" aria-label="内存 MiB" placeholder="内存 MiB" min="1" disabled={!caps.memory}/>
      <label><input type="checkbox" name="hard" disabled={!caps.memory}/> 硬限额</label>
    </>}
    <input name="device" aria-label="设备 major:minor" placeholder="设备 major:minor" pattern="[0-9]+:[0-9]+" disabled={!caps.io} defaultValue={limits.device??undefined}/>
    <input type="number" name="read" aria-label="读取 MiB/s" placeholder="读取 MiB/s" min="0.000001" step="any" disabled={!caps.io} defaultValue={mib(limits.read_bps)}/>
    <input type="number" name="write" aria-label="写入 MiB/s" placeholder="写入 MiB/s" min="0.000001" step="any" disabled={!caps.io} defaultValue={mib(limits.write_bps)}/>
  </>
}

function RuleFields({rule}: {rule?: Partial<LimitRuleDraft>}) {
  return <>
    <input name="ruleName" aria-label="规则名称" placeholder="规则名称" defaultValue={rule?.name} required/>
    <select name="dimension" aria-label="匹配方式" defaultValue={rule?.dimension??'name'}>
      {Object.entries(dimensions).map(([value,label])=><option key={value} value={value}>{label}</option>)}
    </select>
    <input name="matchValue" aria-label="匹配值" placeholder="匹配值" defaultValue={rule?.value} required/>
  </>
}

function readRule(values: FormData, limits: ProcessLimits): LimitRuleDraft {
  return {name:String(values.get('ruleName')),dimension:values.get('dimension') as LimitRuleDraft['dimension'],
    value:String(values.get('matchValue')),limits}
}

function RuleDrawer({close}: {close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const {run,busy,error} = useOperation()
  const rules = useQuery({queryKey:['process-limit-rules'],queryFn:()=>desktop('process_limit_rules')})
  const [editing,setEditing] = useState<LimitRule | 'new' | null>(null)
  useEffect(()=>{
    const element = dialog.current!
    element.showModal()
    return ()=>element.close()
  },[])
  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const draft = readRule(values, readLimits(values))
    const id = editing && editing!=='new' ? editing.id : undefined
    void run(async()=>{
      await desktop('process_limit_rule_save',{...draft,id})
      setEditing(null)
      await rules.refetch()
    })
  }
  return <dialog ref={dialog} aria-label="限额规则" className="dialog rule-drawer"
    onCancel={(event)=>{event.preventDefault();if(!busy)close()}}>
    <div className="row"><h2>限额规则</h2><button type="button" onClick={close} disabled={busy}>关闭</button></div>
    <p className="muted">优先匹配可执行文件路径、进程名、命令行关键词。同类规则取最后保存的一条。</p>
    <ErrorNotice error={error||rules.error}/>
    {rules.isPending && <p role="status">正在读取规则</p>}
    {rules.data?.length===0 && <p>暂无限额规则</p>}
    {rules.data?.map((rule)=><div className="row" key={rule.id}>
      <strong>{rule.name}</strong><span>{dimensions[rule.dimension]} · {rule.value}</span>
      <button disabled={busy} onClick={()=>setEditing(rule)}>编辑</button>
      <button disabled={busy} onClick={()=>void run(async()=>{
        await desktop('process_limit_rule_delete',{id:rule.id})
        if(editing && editing!=='new' && editing.id===rule.id) setEditing(null)
        await rules.refetch()
      })}>删除</button>
    </div>)}
    {editing ? <form className="row" key={editing==='new'?'new':editing.id} onSubmit={save}>
      <RuleFields rule={editing==='new'?undefined:editing}/>
      <LimitFields limits={editing==='new'?undefined:editing.limits}/>
      <button type="button" disabled={busy} onClick={()=>setEditing(null)}>取消编辑</button>
      <button className="primary" disabled={busy}>保存规则</button>
    </form> : <button disabled={busy} onClick={()=>setEditing('new')}>新增规则</button>}
  </dialog>
}

function CgroupHelp() {
  return <details>
    <summary>排查 cgroup v2 委派</summary>
    <p>先核对 cgroup 版本和当前进程所处的子树。若未获委派，请让管理员提供 systemd Delegate=yes 或专用委派子树，再设置 REDESK_CGROUP_ROOT 后重启。不要用 sudo 启动整个应用。</p>
    <CopyCommand command="stat -fc %T /sys/fs/cgroup; cat /proc/self/cgroup"/>
  </details>
}

type SuggestedLimit = Extract<AiAction, {limits:ProcessLimits}>

function Limits({process,recommendation}: {process:Selected; recommendation?:SuggestedLimit}) {
  const {boot,state:{control}} = useDesktop()
  const linux = boot.platform==='Linux'
  const {run,busy,error} = useOperation()
  const [plan,setPlan] = useState<ProcessLimits | 'clear' | null>(null)
  const [persist,setPersist] = useState(false)
  const ruleForm = useRef<HTMLFormElement>(null)
  const caps = control.capabilities
  const managed = control.managed.find((item)=>item.key[0]===process.key[0] && item.key[1]===process.key[1])
  const match = managed?.active ? managed.rule : null
  function preview(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPersist(recommendation?.kind==='save_rule')
    setPlan(readLimits(new FormData(event.currentTarget)))
  }
  return <Panel title="cgroup v2 限额">
    <p className="muted">{caps.reason || caps.scope}</p>
    <p className="muted">内存硬限额可能触发内核 OOM。I/O 限额按指定块设备计算。</p>
    {match ? <p role="status">命中规则：{match.name}（{dimensions[match.dimension]}）</p>
      : managed?.active && <p role="status">当前进程使用临时限额</p>}
    <form className="row" onSubmit={preview}>
      <LimitFields caps={caps} linux={linux} limits={recommendation?.limits}/>
      <button disabled={busy||!(caps.cpu||caps.memory||caps.io)}>预览限额</button>
      <button type="button" disabled={busy||!managed?.active} onClick={()=>setPlan('clear')}>清除限额</button>
    </form>
    <ErrorNotice error={!plan && error}/>
    {plan && <Confirm title="确认资源限额" confirm={plan==='clear'?'确认清除':persist?'保存规则':'确认应用'} busy={busy}
      close={()=>setPlan(null)} onConfirm={()=>void run(async()=>{
        if (plan==='clear') await desktop('process_limit_clear',{key:process.key,confirmed:true})
        else if (persist) {
          const form = ruleForm.current!
          if (!form.reportValidity()) return
          await desktop('process_limit_rule_save',readRule(new FormData(form),plan))
        } else await desktop('process_limit_apply',{...plan,key:process.key,confirmed:true})
        setPlan(null)
      })}>
      <p>{process.name} · PID {process.key[0]}</p><p>{caps.scope}</p>
      {plan!=='clear' && <>
        {linux ? <p>CPU {plan.cpu_cores??'—'} 核 · 权重 {plan.cpu_weight??'—'} · 内存软限额 {formatBytes(plan.memory_high)} · 硬限额 {formatBytes(plan.memory_max)}</p>
          : <p>CPU {plan.cpu_cores??'—'} 核 · 内存 {formatBytes(plan.memory_bytes)}{plan.hard_memory?'（硬限额）':''}</p>}
        <p>设备 {plan.device??'—'} · 读 {formatBytes(plan.read_bps)}/s · 写 {formatBytes(plan.write_bps)}/s</p>
        {linux && <label className="row"><input type="checkbox" checked={persist} onChange={(event)=>setPersist(event.target.checked)}/>保存为持久化规则</label>}
        {persist && <>
          <form className="row" ref={ruleForm} onSubmit={(event)=>event.preventDefault()}>
            <RuleFields rule={{name:process.name,value:process.name}}/>
          </form>
          <p className="muted">规则会在进程刷新时自动应用，当前进程的临时覆盖优先。</p>
        </>}
      </>}
      <ErrorNotice error={error}/>
    </Confirm>}
  </Panel>
}

function ProcessDetails({process,recommendation}: {process:Selected; recommendation?:SuggestedLimit}) {
  const {run,busy,error} = useOperation()
  const [stop,setStop] = useState(false)
  const [message,setMessage] = useState('')
  const [tab,setTab] = useState('趋势')
  const [metric,setMetric] = useState('rss')
  const {report,trace} = process
  const tabs = ['趋势','内存构成','打开文件']
  return <>
    <Panel title={process.name+' · PID '+process.key[0]}>
      <div className="row">{['rss','cpu_percent','read_bps','write_bps'].map((name)=><span className="datum" key={name}>{metrics[name as keyof typeof metrics]} <strong>{metricValue(name,report?.metrics[name]??(name==='rss'?process.rss:null))}</strong></span>)}</div>
      <button onClick={()=>setStop(true)} disabled={busy || process.key[0]===1}>结束进程</button>
      <p role="status">{message||process.message}</p>
      <ErrorNotice error={!stop && error}/>
      {stop && <Confirm title="结束进程（SIGTERM）" confirm="确认发送 SIGTERM" close={()=>setStop(false)} busy={busy} onConfirm={()=>void run(async()=>{
        const result = await desktop('process_stop',{key:process.key,confirmed:true})
        setMessage(result.message);setStop(false)
      })}>
        <p>{process.name} · PID {process.key[0]} · 创建时间 {new Date(process.key[1]*1000).toLocaleString()}</p>
        <p>发送前由 Python 使用 pidfd 并复核 PID 和创建时间。仅发送 SIGTERM 至所选进程，使用当前用户权限。</p>
        <ErrorNotice error={error}/>
      </Confirm>}
    </Panel>
    <Panel title="资源明细">
      <div className="row">{tabs.map((item)=><button aria-pressed={tab===item} key={item} onClick={()=>setTab(item)}>{item}</button>)}</div>
      {tab==='趋势' && <>
        <select aria-label="趋势指标" value={metric} onChange={(event)=>setMetric(event.target.value)}>
          {['rss','cpu_percent','read_bps','write_bps'].map((item)=><option key={item} value={item}>{metrics[item as keyof typeof metrics]}</option>)}
        </select>
        <Suspense fallback={<p>加载图表…</p>}><PerformanceChart points={report?.curves[metric]??[]} metric={metric}/></Suspense>
      </>}
      {tab==='内存构成' && <dl className="stack">{Object.entries(metrics).filter(([name])=>['rss','uss','pss','anonymous','file_pss','shared_pss','swap'].includes(name)).map(([name,label])=><div key={name} className="row"><dt>{label}</dt><dd>{metricValue(name,report?.metrics[name])}</dd></div>)}</dl>}
      {tab==='打开文件' && <DataFields label={tab} rows={report?.open_files??[]}/>}
    </Panel>
    <details className="panel process-advanced" open={recommendation ? true : undefined}>
      <summary>高级工具</summary>
      <Panel title="文件调用跟踪">
        <button disabled={busy} onClick={()=>void run(async()=>{await desktop('process_trace',{enabled:!trace?.active})})}>{trace?.active?'停止跟踪':'开始跟踪'}</button>
        <p className="muted">{trace?.status}</p>
        <Suspense fallback={<p>加载跟踪…</p>}><TraceTerminal events={trace?.events??[]}/></Suspense>
      </Panel>
      <Limits process={process} recommendation={recommendation}/><BlockTrace process={process}/><AiPanel/>
    </details>
  </>
}

export function MemoryPage() {
  const {boot,state:{memory,control}} = useDesktop()
  const [rulesOpen,setRulesOpen] = useState(false)
  const [analysis,setAnalysis] = useState<{key:Key; name:string}>()
  const {run,busy,error} = useOperation()
  const [page,setPage] = useState(0)
  const [query,setQuery] = useState('')
  const [sort,setSort] = useState('rss')
  const {tree,setTree} = useProcessView()
  const [expansion,setExpansion] = useState<{open:boolean; exceptions:Key[]}>({open:true,exceptions:[]})
  const treeOptions = tree ? {expand_tree:expansion.open,tree_exceptions:expansion.exceptions} : undefined
  const exceptions = new Set(expansion.exceptions.map((key)=>key.join(':')))
  const isExpanded = (key:Key) => expansion.open!==exceptions.has(key.join(':'))
  function toggleBranch(key:Key) {
    const id = key.join(':')
    setExpansion((value)=>({...value,exceptions:value.exceptions.some((item)=>item.join(':')===id)
      ? value.exceptions.filter((item)=>item.join(':')!==id) : [...value.exceptions,key]}))
  }
  function toggleAll(open:boolean) {
    setExpansion({open,exceptions:[]})
    setPage(0)
  }
  const [params] = useSearchParams()
  const location = useLocation()
  const recommendation = location.state?.recommendation as Exclude<AiAction,{kind:'cleanup'}> | undefined
  const focus = useRef('')
  const [focused,setFocused] = useState<Key>()
  const pid = Number(params.get('pid')), created = Number(params.get('created'))
  useEffect(()=>{
    if (!Number.isSafeInteger(pid) || pid<=0 || !Number.isFinite(created) || created<=0) return
    if (focus.current===location.key) return
    focus.current = location.key
    const key:Key = [pid,created]
    setFocused(key);setQuery(String(pid));setPage(0)
    void run(async()=>{await desktop('process_select',{key})})
  },[pid,created,location.key,run])
  const processes = useQuery({queryKey:['processes',page,query,sort,tree,focused,treeOptions],refetchInterval:1000,
    placeholderData:keepPreviousData,
    queryFn:()=>desktop('process_rows',{offset:page*100,limit:100,query,sort,tree,key:focused,...treeOptions})})
  useEffect(()=>{
    if (processes.isPlaceholderData || !processes.data) return
    const lastPage = Math.max(0, Math.ceil(processes.data.total/100)-1)
    if (page>lastPage) setPage(lastPage)
  },[page,processes.data,processes.isPlaceholderData])
  const selected = focused && memory.selected?.key.join(':')!==focused.join(':') ? null : memory.selected
  const suggestion = recommendation?.key.join(':')===selected?.key.join(':') ? recommendation : undefined
  const resultRows = processes.data?.rows ?? []
  const rows = tree ? resultRows.filter((row)=>row.ancestor_keys?.every(isExpanded) ?? true) : resultRows
  const [hovered,setHovered] = useState<Key>()
  const commandLine = useQuery({queryKey:['process-command-line',hovered],enabled:!!hovered,
    queryFn:()=>desktop('process_command_line',{key:hovered!}),staleTime:10000,gcTime:60000,retry:false})
  const batches: Key[][] = []
  for (let index=0; index<rows.length; index+=32) batches.push(rows.slice(index,index+32).map((row)=>row.key))
  const icons = useQueries({queries:batches.map((keys)=>queryOptions({
    queryKey:['process-icons',keys],queryFn:()=>desktop('process_icons',{keys}),
    staleTime:Infinity,refetchInterval:(query)=>query.state.data?.pending?750:false,
  }))})
  const processIcons = new Map(icons.flatMap(({data})=>
    Object.entries(data?.icons??{}).map(([key,src])=>[key.split(':').map(Number).join(':'),src] as const)))
  return <><h1>内存监测</h1><p className="muted">每秒采样 · 物理内存 {formatBytes(memory.total)} · 可用 {formatBytes(memory.available)} · {memory.process_count} 个进程</p>
    <PressurePanel platform={boot.platform} sample={memory.pressure} guard={control.pressure_guard}
      reason={control.capabilities.memory ? undefined : control.capabilities.reason} selectedName={selected?.name} selectedKey={selected?.key}
      recommendation={suggestion?.kind==='low_priority'&&selected ? {name:selected.name, id:location.key} : undefined}/>
    {boot.platform==='Linux' && control.capabilities.reason &&
      !(control.capabilities.cpu && control.capabilities.memory && control.capabilities.io) && <CgroupHelp/>}
    {boot.platform==='Linux' && <button onClick={()=>setRulesOpen(true)}>管理限额规则</button>}
    {rulesOpen && <RuleDrawer close={()=>setRulesOpen(false)}/>}
    <div className="columns memory-columns"><Panel title="进程">
      <div className="row"><input value={query} onChange={(event)=>{setQuery(event.target.value);setFocused(undefined);setPage(0)}} placeholder="搜索进程或 PID" aria-label="搜索进程或 PID"/>
        <select value={sort} onChange={(event)=>{setSort(event.target.value);setPage(0)}} aria-label="进程排序"><option value="rss">RSS</option><option value="pid">PID</option><option value="name">名称</option></select>
        <label><input type="checkbox" checked={tree} onChange={(event)=>{setTree(event.target.checked);setPage(0)}}/> 进程树</label>
        {tree && <>
          <button type="button" disabled={expansion.open && !expansion.exceptions.length} onClick={()=>toggleAll(true)}>全部展开</button>
          <button type="button" disabled={!expansion.open && !expansion.exceptions.length} onClick={()=>toggleAll(false)}>全部折叠</button>
        </>}
      </div>
      <ErrorNotice error={error||processes.error}/>
      <VirtualRows rows={rows} rowKey={(row)=>row.id} className="process-list" label="进程列表" height={520} rowHeight={64}
        header={<div className="process-list-layout process-head" aria-hidden="true">
          <div className="process-columns"><span>进程名称</span><span>PID</span><span>内存</span></div><span>AI</span>
        </div>} render={(row)=>{
          const id = row.key.join(':')
          const expanded = isExpanded(row.key)
          const depth = Math.min(row.depth,4)
          const command = hovered?.join(':')===id ? commandLine.data : null
          return <div className="process-list-layout process-list-item" style={{'--process-depth':tree ? depth : 0} as CSSProperties}>
            {tree && row.has_children && <button type="button" className="process-toggle" aria-expanded={expanded}
              aria-label={(expanded?'折叠':'展开')+' '+row.name+' · PID '+row.key[0]}
              onClick={(event)=>{event.stopPropagation();toggleBranch(row.key)}}>{expanded?'▾':'▸'}</button>}
            <button disabled={busy} aria-pressed={row.key[0]===selected?.key[0]&&row.key[1]===selected?.key[1]}
              onClick={()=>void run(async()=>{await desktop('process_select',{key:row.key})})}
              className="process-columns process-row">
              <span className="process-name" title={command ? row.name+'\n'+command : row.name}
                onMouseEnter={()=>setHovered(row.key)}>
                {tree && <span className="process-tree-space" aria-hidden="true"/>}
                {processIcons.get(id) ? <img className="process-icon" src={processIcons.get(id)} alt=""/>
                  : <Cpu className="process-icon process-icon-default" aria-hidden="true"/>}
                <span className="process-label">{row.name}</span>
              </span>
              <span>{row.key[0]}</span><span>{formatBytes(row.rss)}</span>
            </button>
            <AiRowButton label="AI 分析与预测" target={row.name+' · PID '+row.key[0]} onClick={()=>setAnalysis(row)}/>
          </div>
        }}/>
      <Pagination result={processes.data} page={page} change={setPage}/>
    </Panel><div>{selected ? <ProcessDetails key={location.key+selected.key.join(':')} process={selected} recommendation={suggestion?.kind==='low_priority'?undefined:suggestion}/> : <Panel title="资源明细"><p className="muted">选择一个进程查看资源明细。</p></Panel>}</div></div>
    {analysis && <AiDrawer input={{mode:'process',key:analysis.key}} title={'AI 分析与预测 · '+analysis.name+' · PID '+analysis.key[0]}
      close={()=>setAnalysis(undefined)}/>}
  </>
}
