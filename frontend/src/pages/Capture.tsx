import { memo, useEffect, useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { FolderOpen, ShieldAlert, Square, Play } from 'lucide-react'
import { AdvancedOptions } from '../components/AdvancedOptions'
import { DevicePicker } from '../components/DevicePicker'
import { EmptyState } from '../components/EmptyState'
import { InfoTip } from '../components/InfoTip'
import { MetricCard } from '../components/MetricCard'
import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import { FioComparison } from '../components/FioComparison'
import { FioExport } from './FioExport'
import { CopyCommand } from '../components/CopyCommand'
import { TraceFeaturesCard } from '../components/TraceFeaturesCard'
import { ErrorNotice, useDesktopSelection, useOperation } from '../components/ui'
import type { DesktopState, LongTraceSample, ProcessRow } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop, exportTxt, pickFolder } from '../lib/tauri'
import './Capture.css'

const sessionStatus = { starting: '正在启动', running: '采集中', stopping: '正在停止', stopped: '已停止', failed: '采集失败' }
const exportStatus = { idle: '等待转换', running: '后台转换中', done: '转换完成', failed: '转换失败' }
const stopReason: Record<string, string> = {
  target_exit: '目标进程已退出', manual: '手动停止', low_disk: '输出磁盘达到预留空间',
  app_close: '应用关闭', collector_exit: '采集工具已退出', worker_exit: '采集进程已退出',
}

function clock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds))
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .map(value => String(value).padStart(2, '0')).join(':')
}

type Session = DesktopState['long_trace']['sessions'][number]

type Target = Pick<ProcessRow, 'key'|'name'>
type Metric = 'bytes'|'count'

function captureSelection({memory,long_trace}:DesktopState) {
  return {selected:memory.selected && {key:memory.selected.key,name:memory.selected.name},sessions:long_trace.sessions, unreadable:long_trace.unreadable_sessions ?? 0,unreadableFiles:long_trace.unreadable_files}
}

const ThroughputChart = memo(function ThroughputChart({samples, metric, active}: {
  samples:LongTraceSample[]; metric:Metric; active:boolean
}) {
  const data = samples.slice(1).flatMap((point, index) => {
    const previous = samples[index]
    const interval = point.elapsed_seconds - previous.elapsed_seconds
    if (interval <= 0) return []
    return [{time: point.elapsed_seconds, read: Math.max(0, point[`read_${metric}`] - previous[`read_${metric}`]) / interval,
      write: Math.max(0, point[`write_${metric}`] - previous[`write_${metric}`]) / interval}]
  })
  const display = (value: number) => metric === 'bytes' ? `${formatBytes(value)}/s` : `${value.toLocaleString(undefined, {maximumFractionDigits: 1})} IOPS`

  if (!data.length) return <EmptyState title={active?'等待足够的 I/O 采样':'本次采集的速率样本不足'}/>
  return <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{top: 8, right: 18, bottom: 2}}>
        <CartesianGrid stroke="var(--line)" vertical={false}/>
        <XAxis type="number" dataKey="time" domain={['dataMin','dataMax']} allowDecimals={false} tickFormatter={clock} tickMargin={8}
          tick={{fill: 'var(--muted)', fontSize: 11}} axisLine={false} tickLine={false}/>
        <YAxis width={98} tickFormatter={display} axisLine={false} tickLine={false}
          tick={{fill: 'var(--muted)', fontSize: 11}}/>
        <Tooltip contentStyle={{background:'var(--panel)',borderColor:'var(--line)',color:'var(--text)'}} labelFormatter={value => clock(Number(value))} formatter={value => display(Number(value))}/>
        <Area type="linear" dataKey="read" name="读取" stroke="var(--capture-read)" fill="var(--capture-read)"
          strokeWidth={2} fillOpacity={.18} dot={false} isAnimationActive={false}/>
        <Area type="linear" dataKey="write" name="写入" stroke="var(--capture-write)" fill="var(--capture-write)"
          strokeDasharray="5 2" strokeWidth={2} fillOpacity={.12} dot={false} isAnimationActive={false}/>
      </AreaChart>
  </ResponsiveContainer>
})

function CaptureError({error}: {error?:string|null}) {
  if (!error) return null
  return <>
    <ErrorNotice error={error}/>
    {/未找到\s*(blktrace|blkparse)/i.test(error) && <CopyCommand command="sudo apt install blktrace"/>}
    {/尚未授权块设备采集|sudo: a password is required/.test(error) &&
      <div className="muted">请先在终端执行临时授权，再从同一终端以普通用户启动 ReDesk。
        <CopyCommand command="sudo -v"/>
      </div>}
  </>
}

function CaptureConfig({selected,minimumMiB,active,onStart,viewingHistory}: {
  selected:Target|null; minimumMiB:number; active?:Session; onStart:(id:string)=>void; viewingHistory:boolean
}) {
  const {busy,run,error,clearError} = useOperation()
  const [search,setSearch] = useState('')
  const [query,setQuery] = useState('')
  const [target,setTarget] = useState<Target|null>(selected)
  const [wholeDevice,setWholeDevice] = useState(false)
  const [stopOnClose,setStopOnClose] = useState(false)
  const [stopOnExit,setStopOnExit] = useState(true)
  const [pickedDevices,setPickedDevices] = useState<string[]|null>(null)
  const [customDirectory,setCustomDirectory] = useState<string|null>(null)
  const manualPid = !target && /^\d{1,10}$/.test(search.trim()) ? Number(search) : null
  const invalidPid = manualPid!==null && (manualPid<1 || manualPid>2147483647)
  const needsSelection = !target && !!search.trim() && manualPid===null
  const key = target?.key
  const hasTarget = !!key || manualPid!==null
  const byProcess = hasTarget && !wholeDevice
  useEffect(()=>{
    if (!search) { setQuery(''); return }
    const timer = setTimeout(()=>setQuery(search),180)
    return ()=>clearTimeout(timer)
  },[search])
  const processes = useQuery({queryKey:['capture-processes',query], enabled:!active,
    queryFn:()=>desktop('process_rows',{query,limit:50,sort:'pid'})})
  const rows = query===search ? processes.data?.rows : undefined
  const available = useQuery({queryKey:['capture-block-devices',key],enabled:!active,
    queryFn:()=>desktop('long_trace_devices',key?{key}:{})})
  const devices = pickedDevices ?? available.data?.filter(item=>item.suggested).map(item=>item.path) ?? []
  const output = useQuery({queryKey:['capture-output',devices],enabled:!active && !available.isPending,
    queryFn:()=>desktop('long_trace_output',{devices})})
  const directory = customDirectory ?? output.data?.directory ?? ''
  const alternate = output.data?.alternate
  const missing = !available.isPending && devices.some(path=>!available.data?.some(item=>item.path===path))
  const disabled = busy || !!active || available.isPending || !devices.length || missing || !directory.trim() || needsSelection || invalidPid

  function setDirectory(path:string|null) {
    clearError()
    setCustomDirectory(path)
  }

  function start(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled) return
    const values = new FormData(event.currentTarget)
    void run(async()=>{
      const next = await desktop('long_trace_start',{
        pid:byProcess ? key?.[0] ?? manualPid : null, created:byProcess ? key?.[1] ?? null : null,
        devices,directory:directory.trim(),options:{
          stop_on_close:stopOnClose,stop_on_target_exit:byProcess && stopOnExit,
          min_free_bytes:Number(values.get('min_free_mib'))*1024**2,
          buffer_kib:Number(values.get('buffer_kib')),buffer_count:Number(values.get('buffer_count')),
        },
      })
      onStart(next.sessions[0]?.id ?? '')
    })
  }

  return <form id="capture-config" className="panel capture-config" onSubmit={start} onInvalidCapture={event=>{
    const settings = (event.target as HTMLElement).closest('details')
    if (settings) settings.open=true
  }}>
    <fieldset disabled={busy || !!active} hidden={!!active}>
      <div className="capture-field">
        <label htmlFor="capture-process">目标进程</label>
        <div className="capture-process-input">
          <input value={search} onChange={event=>{
            setSearch(event.target.value)
            setTarget(null)
            setWholeDevice(false)
            clearError()
          }} placeholder="搜索进程或输入 PID" aria-label="搜索进程名称或 PID"/>
          <select id="capture-process" value={key?.join(':') ?? (needsSelection?'search':manualPid===null?'':'manual')}
            onChange={event=>{
              if (!event.target.value) setSearch('')
              clearError()
              setTarget(rows?.find(row=>row.key.join(':')===event.target.value) ?? null)
              setWholeDevice(false)
              setPickedDevices(null)
            }}>
            {needsSelection && <option value="search" disabled>{!rows?'搜索中…':rows.length?'请选择搜索结果':'未找到进程'}</option>}
            <option value="">整设备（不指定进程）</option>
            {manualPid!==null && <option value="manual">手动输入 · PID {manualPid}</option>}
            {target && !rows?.some(row=>row.key.join(':')===target.key.join(':')) &&
              <option value={target.key.join(':')}>{target.name} · PID {target.key[0]}</option>}
            {rows?.map(row=><option value={row.key.join(':')} key={row.id}>{row.name} · PID {row.key[0]}</option>)}
          </select>
        </div>
      </div>
      {invalidPid && <ErrorNotice error="请输入有效的 PID"/>}
      <div className="capture-field">
        <span>采集设备<InfoTip label="设备用途说明">根据根分区、已启用的交换区和只读标记识别用途。选择进程后，默认勾选它已打开文件所在的设备。</InfoTip></span>
        {!available.error && <DevicePicker devices={available.data ?? []} selected={devices}
          pending={available.isPending} onChange={paths=>{clearError();setPickedDevices(paths)}}/>}
        <ErrorNotice error={available.error}/>
      </div>
      {missing && !available.error && <div className="row">
        <ErrorNotice error="部分设备已不可用，请重新选择。"/>
        <button type="button" onClick={()=>setPickedDevices(null)}>重选设备</button>
      </div>}
      <div className="capture-field">
        <label htmlFor="capture-directory">输出目录</label>
        <div className="capture-directory">
          <input id="capture-directory" required value={directory} title={directory} onChange={event=>setDirectory(event.target.value)} placeholder="选择或输入保存目录"/>
          {directory && <PathCopy path={directory} label="复制输出目录" iconOnly/>}
          <button type="button" onClick={()=>void run(async()=>{
            const value = await pickFolder()
            if (typeof value==='string') setDirectory(value)
          })}><FolderOpen size={15} aria-hidden="true"/>浏览</button>
          {alternate && directory!==alternate &&
            <button type="button" title={'使用其他磁盘上的可写目录：'+alternate} onClick={()=>setDirectory(alternate)}>换用另一磁盘</button>}
          {customDirectory!==null && output.data && <button type="button" onClick={()=>setDirectory(null)}>恢复默认目录</button>}
        </div>
      </div>
      <ErrorNotice error={processes.error || output.error}/>
      <div className="capture-settings">
        <AdvancedOptions title="高级设置">
          <div className="capture-options">
            <label>采集范围<select aria-label="采集范围" value={byProcess?'process':'device'}
              onChange={event=>setWholeDevice(event.target.value==='device')}>
              <option value="process" disabled={!hasTarget}>目标进程主线程</option>
              <option value="device">整设备</option>
            </select></label>
            <label>预留空间 <input key={minimumMiB} name="min_free_mib" aria-label="预留空间 MiB" type="number"
              min={minimumMiB} max={2**43-1} step="1" defaultValue={minimumMiB} required/> MiB</label>
            <label>缓冲区 <input name="buffer_kib" aria-label="缓冲区 KiB" type="number" min="4" max="4096" defaultValue="512" required/> KiB</label>
            <label>缓冲区数 <input name="buffer_count" aria-label="缓冲区数" type="number" min="2" max="32" defaultValue="4" required/></label>
            <label><input name="stop_on_target_exit" type="checkbox" checked={byProcess && stopOnExit} disabled={!byProcess}
              onChange={event=>setStopOnExit(event.target.checked)}/> 进程退出时停止</label>
            <label><input name="stop_on_close" type="checkbox" checked={stopOnClose}
              onChange={event=>setStopOnClose(event.target.checked)}/> 关闭应用时停止</label>
          </div>
        </AdvancedOptions>
        <div className="row capture-start">
          <StatusBadge tone={byProcess?'info':'neutral'}>{byProcess?'主线程':'整设备'}</StatusBadge>
          <button className="capture-primary primary" type="submit" disabled={disabled}>
            <Play size={14} aria-hidden="true"/>开始采集
          </button>
        </div>
      </div>
    </fieldset>
    {active && <div className="capture-line">
      <div className="row">
        <strong>{active.pid?'PID '+active.pid+' · 主线程':'整设备'}</strong>
        {active.devices.map(path=><PathCopy key={path} path={path}/>)}
      </div>
      <button type="button" className="capture-stop" disabled={busy || active.status==='stopping'}
        onClick={()=>void run(async()=>{await desktop('long_trace_stop',{id:active.id})})}>
        <Square size={13} aria-hidden="true"/>{viewingHistory?'停止正在进行的采集':'停止采集'}
      </button>
    </div>}
    <p className="capture-privacy"><ShieldAlert size={15} aria-hidden="true"/>
      <span>需系统授权，原始轨迹可能包含同设备上其他进程的 I/O。{!(active?.options.stop_on_close ?? stopOnClose) && '关窗后继续采集。'}</span>
    </p>
    <CaptureError error={error}/>
  </form>
}

function SessionDetails({session}: {session:Session}) {
  const [open,setOpen] = useState(false)
  const {options} = session
  return <AdvancedOptions title="会话详情与 I/O 特征" onToggle={setOpen}>
    {open && <>
      <dl className="capture-details">
        <div><dt>I/O 事件</dt><dd>{session.read_count==null || session.write_count==null ? '—' : (session.read_count+session.write_count).toLocaleString()}</dd></div>
        <div><dt>丢失事件</dt><dd>{session.dropped?.toLocaleString() ?? '—'}</dd></div>
        <div><dt>输出磁盘可用</dt><dd>{formatBytes(session.free_bytes)}</dd></div>
        <div><dt>预留空间</dt><dd>{formatBytes(options.min_free_bytes)}</dd></div>
        <div><dt>目标进程</dt><dd>{session.target_alive==null?'—':session.target_alive?'运行中':'已退出'}</dd></div>
        <div><dt>结束原因</dt><dd>{session.reason?stopReason[session.reason] ?? session.reason:'—'}</dd></div>
        <div><dt>采集设备</dt><dd>{session.devices.map(path=><PathCopy key={path} path={path}/>)}</dd></div>
        <div><dt>缓冲区</dt><dd>{options.buffer_kib && options.buffer_count ? options.buffer_kib+' KiB × '+options.buffer_count : '—'}</dd></div>
      </dl>
      <TraceFeaturesCard features={session.features}/>
    </>}
  </AdvancedOptions>
}

function CaptureExports({session}: {session?:Session}) {
  const {busy,run,error} = useOperation()
  const txt = useOperation()
  const [saved,setSaved] = useState<Awaited<ReturnType<typeof exportTxt>>>()
  const conversion = session?.export
  const ready = session?.status==='stopped' && !session.dropped && !!session.bytes_written
  const progress = conversion?.total_bytes ? Math.min(100,Math.floor(conversion.processed_bytes/conversion.total_bytes*100)) : 0

  return <section className="capture-exports" aria-label="轨迹与导出">
    <div className="row">
      <button disabled={busy || !session} onClick={()=>void run(async()=>{
        if (session) await desktop('long_trace_open',{id:session.id,kind:'raw'})
      })}>打开原始目录</button>
      <button disabled={txt.busy || !ready} onClick={()=>void txt.run(async()=>{
        setSaved(undefined)
        if (session) setSaved(await exportTxt(session.id))
      })}>{txt.busy?'正在导出 TXT…':'导出 TXT'}</button>
      {conversion?.status==='done' ? <button disabled={busy} onClick={()=>void run(async()=>{
        if (session) await desktop('long_trace_open',{id:session.id,kind:'mqsim'})
      })}>打开 MQSim 目录</button> :
        <button disabled={busy || !ready || conversion?.status==='running'} onClick={()=>void run(async()=>{
          if (session) await desktop('long_trace_convert',{id:session.id})
        })}>{conversion?.status==='failed'?'重试导出 MQSim':'导出 MQSim'}</button>}
      {session ? <FioExport session={session}/> : <button disabled>导出 fio 配置</button>}
      <InfoTip label="导出格式说明">完整停止且无已知丢失后可导出。TXT 按采集顺序列出下发的读写请求：内核时间（纳秒）、设备、PID、读写、起始 LBA（512 字节扇区）、字节数。指定进程时只含主线程。MQSim 在后台按设备转换，切走后可回来查看进度。fio 仅生成配置，不启动压测。</InfoTip>
    </div>
    {session?.raw_path && <div className="row"><span>原始轨迹</span><PathCopy path={session.raw_path}/></div>}
    {saved && <div className="row" role="status">TXT · {saved.count.toLocaleString()} 条<PathCopy path={saved.path}/></div>}
    {saved===null && <p role="status">已取消 TXT 导出，未写入文件。</p>}
    {conversion && conversion.status!=='idle' && <div className="capture-progress" role="status">
      <span>MQSim · {exportStatus[conversion.status]}</span>
      {conversion.status==='running' && <><progress aria-label="MQSim 转换进度" max={100} value={progress}/>{progress}%</>}
      {conversion.status==='done' && <span>{conversion.rows.toLocaleString()} 条</span>}
    </div>}
    {(Array.isArray(conversion?.paths) ? conversion.paths : conversion?.path ? [conversion.path] : []).map(path=><div className="row" key={path}><PathCopy path={path}/></div>)}
    <ErrorNotice error={txt.error || error || conversion?.error}/>
  </section>
}

export function CapturePage() {
  const {boot,state:{selected,sessions,unreadable,unreadableFiles}} = useDesktopSelection(captureSelection)
  const [sessionId,setSessionId] = useState('')
  const [metric,setMetric] = useState<Metric>('bytes')
  const active = sessions.find(item=>item.status==='starting' || item.status==='running' || item.status==='stopping')
  const session = sessions.find(item=>item.id===sessionId) ?? active ?? sessions[0]
  const elapsed = session?.started_at==null ? 0 : (session.ended_at ?? Date.now()/1000)-session.started_at
  const rawRate = session && session===active && elapsed>0 ? session.bytes_written/elapsed : 0
  const reserve = session?.options.min_free_bytes ?? boot.long_trace_min_free_mib*1024**2
  const timeToReserve = session?.free_bytes!=null && rawRate>0 ? Math.max(0,session.free_bytes-reserve)/rawRate : null

  return <div className="capture-page">
    <header className="row">
      <h1>进程 I/O 采集</h1>
      <span role="status"><StatusBadge tone={active?.status==='running'?'success':active?'info':'neutral'}>
        {active?sessionStatus[active.status]:'空闲'}
      </StatusBadge></span>
      <InfoTip label="采集说明">需要 blktrace 和已有授权。按进程统计时只归集可核验的主线程请求，不包括内核代写。建议保存到另一块磁盘；可用空间降到预留阈值时自动停止。</InfoTip>
    </header>
    {unreadable>0 && <p role="status" className="warning">有 {unreadable} 条采集记录无法读取，已跳过；原文件未被删除。请先核对配置目录 long-traces 下的记录，再开始新采集。{unreadableFiles?.join("、")}</p>}
    <CaptureConfig selected={selected} minimumMiB={boot.long_trace_min_free_mib} active={active}
      viewingHistory={!!active && active!==session} onStart={setSessionId}/>
    {session && <>
      <div className="row capture-session">
        <select aria-label="采集会话" value={session.id} onChange={event=>setSessionId(event.target.value)}>
          {sessions.map(item=><option key={item.id} value={item.id}>{item.pid?'PID '+item.pid:'整设备'} · {item.started_at?new Date(item.started_at*1000).toLocaleString():sessionStatus[item.status]}</option>)}
        </select>
        {session!==active && <StatusBadge tone={session.status==='failed'?'danger':'neutral'}>{sessionStatus[session.status]}</StatusBadge>}
        {session===active && <span className="muted">原始写速率 {rawRate?formatBytes(rawRate)+'/s':'—'} · 剩余可写 {timeToReserve==null?'—':timeToReserve>=86400?(timeToReserve/86400).toFixed(1)+' 天':clock(timeToReserve)}</span>}
      </div>
      <CaptureError error={session.error}/>
      {session.reason==='low_disk' && <p role="alert" className="warning">输出分区可用空间已达到 {formatBytes(reserve)} 停止阈值，{session.status==='stopping'?'正在停止采集。':'已结束采集。'}</p>}
      {!!session.dropped && <p role="alert" className="warning">已丢失 {session.dropped.toLocaleString()} 个事件，无法导出。可打开原始目录检查日志。</p>}
      {session.target_alive===false && session.status==='running' && <p role="alert" className="warning">目标进程已退出，设备采集仍在继续。</p>}
    </>}
    <div className="capture-metrics">
      <MetricCard label="采集时长" value={clock(elapsed)}/>
      <MetricCard label="原始数据" value={formatBytes(session?.bytes_written)}/>
      <MetricCard label="读取请求" value={session?.read_count?.toLocaleString() ?? '—'}>
        {session && <small>{formatBytes(session.read_bytes)}</small>}
      </MetricCard>
      <MetricCard label="写入请求" value={session?.write_count?.toLocaleString() ?? '—'}>
        {session && <small>{formatBytes(session.write_bytes)}</small>}
      </MetricCard>
    </div>
    <section className="panel capture-monitor" aria-label="采集监控">
      <div className="capture-line">
        <div className="row capture-legend"><h2>I/O 趋势</h2><span>读取</span><span>写入</span>
          {session && <small>{session.pid?'PID '+session.pid+' · 主线程':'整设备'}</small>}
        </div>
        <div className="capture-switch" role="group" aria-label="速率指标">
          <button aria-pressed={metric==='bytes'} onClick={()=>setMetric('bytes')}>吞吐量</button>
          <button aria-pressed={metric==='count'} onClick={()=>setMetric('count')}>IOPS</button>
        </div>
      </div>
      <div className="capture-plot">{session ? <ThroughputChart samples={session.samples} metric={metric} active={session===active}/> :
        <EmptyState title="开始采集后显示读写速率"/>}</div>
      <CaptureExports key={session?.id} session={session}/>
      {session && <SessionDetails key={'details:'+session.id} session={session}/>}
    </section>
    <FioComparison/>
  </div>
}
