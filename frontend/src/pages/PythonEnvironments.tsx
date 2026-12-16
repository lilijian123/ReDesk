import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef, OnChangeFn, SortingState } from '@tanstack/react-table'
import { CheckCircle2, Info, Trash2, TriangleAlert } from 'lucide-react'
import { Confirm, ErrorNotice, Pagination, useDesktop, useOperation } from '../components/ui'
import { formatBytes } from '../lib/format'
import { desktop, pickFolder } from '../lib/tauri'
import { CleanupTable, ResultMetrics, ScanProgress, ScanSettings } from './CleanupLayout'

const kinds = {
  venv: 'venv', conda: 'Conda', poetry: 'Poetry', pipenv: 'Pipenv',
  pycache: '__pycache__', pip_cache: 'pip 缓存', uv_cache: 'uv 缓存',
}

export interface PythonEnvironmentState {
  job_id: string
  generation: number
  busy: boolean
  phase: 'idle' | 'scanning' | 'done' | 'cancelled' | 'failed'
  files_seen: number
  skipped: number
  total: number
  errors: string[]
}

export interface PythonEnvironmentRow {
  id: string
  path: string
  kind: keyof typeof kinds
  bytes: number
  modified_at: number
  broken: boolean | null
  active: boolean
  priority: number
  evidence: string
  recyclable: boolean
}

export interface PythonEnvironmentPreview {
  token: string
  path: string
  bytes: number
}

export function PythonEnvironments() {
  const {state, boot} = useDesktop('python_environments')
  const scan = state.python_environments
  const {run, busy, error} = useOperation()
  const [roots, setRoots] = useState([boot.home])
  const [included, setIncluded] = useState([boot.home])
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [page, setPage] = useState(0)
  const [sorting,setSorting] = useState<SortingState>([{id:'priority',desc:true}])
  const [selected,setSelected] = useState<PythonEnvironmentRow|null>(null)
  const [preview, setPreview] = useState<PythonEnvironmentPreview | null>(null)
  const [result, setResult] = useState('')
  const [stopping, setStopping] = useState(false)
  const sort = sorting[0]
  const rows = useQuery({
    queryKey: ['python-env-rows', scan.generation, scan.phase, page, query, kind, sort],
    enabled: !scan.busy && scan.generation > 0,
    queryFn: () => desktop('python_env_rows', {offset:page*100, limit:100, query, kind, sort:sort.id, descending:sort.desc}),
  })
  const status = {idle:'等待扫描', scanning:stopping?'正在停止…':'正在扫描', done:'扫描完成',
    cancelled:'已停止 · 部分结果', failed:'扫描未完成 · 部分结果'}[scan.phase]
  const onSortingChange: OnChangeFn<SortingState> = (update) => {setSorting(update);setPage(0)}

  const columns: ColumnDef<PythonEnvironmentRow>[] = [
    {id:'selection',header:'选择',cell:({row:{original}})=><input type="radio" name="python-scan-selection"
      aria-label={'选择 '+original.path} checked={selected?.id===original.id} disabled={!original.recyclable||busy}
      onChange={()=>setSelected(original)}/>},
    {accessorKey:'path',header:'路径',cell:({row:{original}})=><strong className="scan-ellipsis" title={original.path}>{original.path}</strong>},
    {accessorKey:'kind',header:'类型',cell:({row:{original}})=>kinds[original.kind]},
    {accessorKey:'bytes',header:'大小',cell:({row:{original}})=>formatBytes(original.bytes)},
    {accessorKey:'modified_at',header:'修改日期',cell:({row:{original}})=>new Date(original.modified_at*1000).toLocaleDateString()},
    {accessorKey:'priority',header:'优先级',cell:({row:{original}})=><span className={'scan-tag '+(original.recyclable?'scan-medium':'scan-high')}
      title={original.evidence}>{original.recyclable?original.priority:'仅查看'}</span>},
  ]

  return <div className="scan-workspace">
    <div className="scan-heading"><h1>环境清理</h1></div>
    {boot.platform !== 'Linux' ? <section className="scan-card scan-empty">此功能支持 Linux。</section> : <>
      <ScanSettings roots={roots} included={included} home={boot.home} busy={busy} running={scan.busy} stopping={stopping}
        toggle={(path)=>setIncluded((values)=>values.includes(path)?values.filter((value)=>value!==path):[...values,path])}
        add={()=>void run(async()=>{
          const path = await pickFolder()
          if(typeof path==='string') {
            setRoots((values)=>[...new Set([...values,path])])
            setIncluded((values)=>[...new Set([...values,path])])
          }
        })}
        start={()=>void run(async()=>{
          setPage(0);setResult('');setSelected(null);setStopping(false)
          await desktop('python_env_start',included.length===1&&included[0]===boot.home?{}:{roots:included})
        })}
        stop={()=>void run(async()=>{await desktop('python_env_cancel');setStopping(true)})}/>
      <ScanProgress status={status} message={result} active={scan.busy} done={scan.files_seen} total={scan.busy || scan.phase==='idle'?0:scan.files_seen}
        skipped={scan.skipped} errors={scan.errors} incomplete={!scan.busy && scan.phase!=='idle'&&(scan.phase!=='done'||scan.skipped>0)}/>
      <ErrorNotice error={preview?rows.error:error||rows.error}/>
      <div className="scan-results-grid">
        <section className="scan-card scan-results">
          <div className="scan-section-head"><h2>扫描结果</h2><span className="scan-muted">{scan.total.toLocaleString()} 项</span></div>
          <div className="scan-filters">
            <input type="search" aria-label="筛选环境路径" placeholder="筛选环境路径" value={query}
              onChange={(event)=>{setQuery(event.target.value);setPage(0);setSelected(null)}}/>
            <select aria-label="环境类型" value={kind} onChange={(event)=>{setKind(event.target.value);setPage(0);setSelected(null)}}>
              <option value="">全部类型</option>
              {Object.entries(kinds).map(([value,label])=><option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <CleanupTable rows={rows.data?.rows??[]} columns={columns} sorting={sorting} onSortingChange={onSortingChange}
            empty={scan.busy||rows.isFetching?'正在读取结果…':scan.generation?'暂无匹配结果':'请选择位置并开始扫描'}/>
          <div className="scan-list-footer"><Pagination result={rows.data} page={page} change={setPage}/></div>
        </section>
        <aside className="scan-card scan-recommendations" aria-label="清理建议">
          <h2>清理建议</h2>
          <div className="scan-advice"><CheckCircle2 size={17}/><div><span>优先检查</span><strong>失效或长期未使用的环境</strong></div></div>
          <div className="scan-advice"><TriangleAlert size={17}/><div><span>风险提示</span><strong>活动环境及工具缓存仅查看</strong></div></div>
          {selected && <div className="scan-advice"><Info size={17}/><div><span>检测依据</span><p>{selected.evidence}</p></div></div>}
        </aside>
      </div>
      <ResultMetrics count={selected?1:0} bytes={selected?.bytes??0}>
        <button className="primary" disabled={busy||scan.busy||!selected} onClick={()=>void run(async()=>{
          if(selected) setPreview(await desktop('python_env_preview',{id:selected.id}))
        })}><Trash2 size={15}/>移入系统回收站</button>
      </ResultMetrics>
      {preview && <Confirm title="Python 环境回收预览" confirm="确认移入" close={()=>setPreview(null)} busy={busy} onConfirm={()=>void run(async()=>{
        const moved = await desktop('python_env_recycle',{token:preview.token,confirmed:true})
        setPreview(null);setResult('已回收 '+moved.path);setSelected(null);setPage(0)
      })}>
        <p>{preview.path} · {formatBytes(preview.bytes)}</p>
        <p>同分区回收通常不会立即释放空间。</p>
        <ErrorNotice error={error}/>
      </Confirm>}
    </>}
  </div>
}
