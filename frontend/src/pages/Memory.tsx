import { lazy, Suspense, useState, type FormEvent } from 'react'
import { queryOptions, useQueries, useQuery } from '@tanstack/react-query'
import { Cpu } from 'lucide-react'
import { Confirm, DataFields, ErrorNotice, Pagination, Panel, useDesktop, useOperation, VirtualRows } from '../components/ui'
import { desktop } from '../lib/tauri'
import { formatBytes } from '../lib/format'
import type { Calls, Key, Selected } from '../lib/contracts'

const PerformanceChart = lazy(()=>import('../components/PerformanceChart'))

const metrics = {rss:'RSS',uss:'USS',pss:'PSS',anonymous:'匿名内存',file_pss:'文件映射 PSS',shared_pss:'共享 PSS',swap:'交换区',cpu_percent:'CPU（整机）',read_bps:'读取速率',write_bps:'写入速率',threads:'线程数',resources:'文件描述符'}
function metricValue(name:string,value?:number|null) {
  if(value==null) return '—'
  if (name==='cpu_percent') return value.toFixed(1)+'%'
  if (name==='threads'||name==='resources') return value.toLocaleString()
  return formatBytes(value)+(name.endsWith('_bps')?'/s':'')
}

function ProcessDetails({process}: {process:Selected}) {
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
  </>
}

export function MemoryPage() {
  const {state:{memory}} = useDesktop()
  const {run,busy,error} = useOperation()
  const [page,setPage] = useState(0)
  const [query,setQuery] = useState('')
  const [sort,setSort] = useState('rss')
  const [tree,setTree] = useState(true)
  const processes = useQuery({queryKey:['processes',page,query,sort,tree],refetchInterval:1000,
    queryFn:()=>desktop('process_rows',{offset:page*100,limit:100,query,sort,tree})})
  const selected = memory.selected
  const rows = processes.data?.rows ?? []
  const batches: Key[][] = []
  for (let index=0; index<rows.length; index+=32) batches.push(rows.slice(index,index+32).map((row)=>row.key))
  const icons = useQueries({queries:batches.map((keys)=>queryOptions({
    queryKey:['process-icons',keys],queryFn:()=>desktop('process_icons',{keys}),
    staleTime:Infinity,refetchInterval:(query)=>query.state.data?.pending?750:false,
  }))})
  const processIcons = new Map(icons.flatMap(({data})=>
    Object.entries(data?.icons??{}).map(([key,src])=>[key.split(':').map(Number).join(':'),src] as const)))
  return <><h1>内存监测</h1><p className="muted">每秒采样 · 物理内存 {formatBytes(memory.total)} · 可用 {formatBytes(memory.available)} · {memory.process_count} 个进程</p>
    <div className="columns"><Panel title="进程">
      <div className="row"><input value={query} onChange={(event)=>{setQuery(event.target.value);setPage(0)}} placeholder="搜索进程或 PID" aria-label="搜索进程或 PID"/>
        <select value={sort} onChange={(event)=>{setSort(event.target.value);setPage(0)}} aria-label="进程排序"><option value="rss">RSS</option><option value="pid">PID</option><option value="name">名称</option></select>
        <label><input type="checkbox" checked={tree} onChange={(event)=>{setTree(event.target.checked);setPage(0)}}/> 进程树</label></div>
      <ErrorNotice error={error||processes.error}/>
      <div className="process-columns process-head" aria-hidden="true"><span>进程名称</span><span>PID</span><span>内存</span></div>
      <VirtualRows rows={rows} label="进程列表" height={520} rowHeight={48} render={(row)=>
        <button disabled={busy} aria-pressed={row.key[0]===selected?.key[0]&&row.key[1]===selected?.key[1]}
          onClick={()=>void run(async()=>{await desktop('process_select',{key:row.key})})}
          className="process-columns process-row">
          <span className="process-name" style={{paddingInlineStart:Math.min(row.depth,5)*8}} title={row.name}>
            {processIcons.get(row.key.join(':')) ? <img className="process-icon" src={processIcons.get(row.key.join(':'))} alt=""/>
              : <Cpu className="process-icon process-icon-default" aria-hidden="true"/>}
            <span>{row.name}</span>
          </span>
          <span>{row.key[0]}</span><span>{formatBytes(row.rss)}</span>
        </button>}/>
      <Pagination result={processes.data} page={page} change={setPage}/>
    </Panel><div>{selected ? <ProcessDetails key={selected.key.join(':')} process={selected}/> : <Panel title="资源明细"><p className="muted">选择一个进程查看资源明细。</p></Panel>}</div></div>
  </>
}
