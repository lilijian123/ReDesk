import { useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { FioExport } from './FioExport'
import { CopyCommand } from '../components/CopyCommand'
import { TraceFeaturesCard } from '../components/TraceFeaturesCard'
import { ErrorNotice, useDesktop, useOperation } from '../components/ui'
import type { DesktopState, Key, ProcessRow } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop, pickFolder } from '../lib/tauri'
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

function ThroughputChart({session, metric}: {session?: Session; metric: 'bytes'|'count'}) {
  const samples = session?.samples ?? []
  const data = samples.slice(1).flatMap((point, index) => {
    const previous = samples[index]
    const interval = point.elapsed_seconds - previous.elapsed_seconds
    if (interval <= 0) return []
    return [{time: point.elapsed_seconds, read: Math.max(0, point[`read_${metric}`] - previous[`read_${metric}`]) / interval,
      write: Math.max(0, point[`write_${metric}`] - previous[`write_${metric}`]) / interval}]
  })
  const display = (value: number) => metric === 'bytes' ? `${formatBytes(value)}/s` : `${value.toLocaleString(undefined, {maximumFractionDigits: 1})} IOPS`

  return <>
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{top: 8, right: 18, bottom: 2}}>
        <CartesianGrid stroke="var(--capture-line)" vertical={false}/>
        <XAxis type="number" dataKey="time" domain={['dataMin','dataMax']} allowDecimals={false} tickFormatter={clock} tickMargin={8}
          tick={{fill: 'var(--capture-muted)', fontSize: 11}} axisLine={false} tickLine={false}/>
        <YAxis width={77} tickFormatter={display} axisLine={false} tickLine={false}
          tick={{fill: 'var(--capture-muted)', fontSize: 11}}/>
        <Tooltip labelFormatter={value => clock(Number(value))} formatter={value => display(Number(value))}/>
        <Area type="linear" dataKey="read" name="读取" stroke="var(--capture-read)" fill="var(--capture-read)"
          strokeWidth={2} fillOpacity={.18} dot={false} isAnimationActive={false}/>
        <Area type="linear" dataKey="write" name="写入" stroke="var(--capture-write)" fill="var(--capture-write)"
          strokeWidth={2} fillOpacity={.12} dot={false} isAnimationActive={false}/>
      </AreaChart>
    </ResponsiveContainer>
    {!data.length && <p className="capture-chart-empty">{session ? '等待足够的 I/O 采样' : '开始采集后显示读写速率'}</p>}
  </>
}

export function CapturePage() {
  const {boot,state} = useDesktop()
  const minimumMiB = boot.long_trace_min_free_mib
  const {busy, run, error, clearError} = useOperation()
  const [search, setSearch] = useState('')
  const [target, setTarget] = useState<Pick<ProcessRow, 'key' | 'name'> | null>(state.memory.selected)
  const [pickedDevices, setPickedDevices] = useState<string[] | null>(null)
  const [customDirectory, setCustomDirectory] = useState<string | null>(null)
  const [sessionId, setSessionId] = useState('')
  const [metric, setMetric] = useState<'bytes'|'count'>('bytes')
  const sessions = state.long_trace.sessions
  const active = sessions.find(item => item.status === 'starting' || item.status === 'running' || item.status === 'stopping')
  const session = sessions.find(item => item.id === sessionId) ?? active ?? sessions[0]
  const captureError = error || session?.error || ''
  const conversion = session?.export
  const locksForm = busy || Boolean(active)
  const key: Key | undefined = target?.key
  const manualPid = !target && /^\d{1,10}$/.test(search.trim()) ? Number(search) : null
  const needsSelection = !target && !!search.trim() && manualPid === null
  const processes = useQuery({queryKey: ['capture-processes', search],
    queryFn: () => desktop('process_rows', {query: search, limit: 50, sort: 'pid'})})
  const available = useQuery({queryKey: ['capture-block-devices', key],
    queryFn: () => desktop('long_trace_devices', key ? {key} : {})})
  const devices = pickedDevices ?? available.data?.filter(item => item.suggested).map(item => item.path) ?? []
  const output = useQuery({queryKey: ['capture-output', devices],
    queryFn: () => desktop('long_trace_output', {devices})})
  const directory = customDirectory ?? output.data?.directory ?? ''
  const alternate = output.data?.alternate
  const addable = available.data?.filter(item => !devices.includes(item.path)) ?? []
  const elapsed = session?.started_at == null ? 0 : (session.ended_at ?? Date.now() / 1000) - session.started_at
  const events = (session?.read_count ?? 0) + (session?.write_count ?? 0)
  const progress = conversion?.status === 'done' ? 100 : conversion?.total_bytes
    ? Math.min(100, Math.floor(conversion.processed_bytes / conversion.total_bytes * 100)) : 0
  const activeElapsed = active?.started_at == null ? 0 : Date.now() / 1000 - active.started_at
  const rawRate = active && activeElapsed > 0 ? active.bytes_written / activeElapsed : 0
  const timeToReserve = active?.free_bytes != null && rawRate > 0
    ? Math.max(0, active.free_bytes - (active.options.min_free_bytes ?? minimumMiB * 1024 ** 2)) / rawRate : null

  function setDirectory(path: string | null) {
    clearError()
    setCustomDirectory(path)
  }

  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!devices.length || needsSelection) return
    const values = new FormData(event.currentTarget)
    const [pid, created] = target?.key ?? [manualPid, null]
    void run(async () => {
      const next = await desktop('long_trace_start', {pid, created, devices, directory: directory.trim(), options: {
        stop_on_close: values.has('stop_on_close'),
        stop_on_target_exit: values.has('stop_on_target_exit'),
        min_free_bytes: Number(values.get('min_free_mib')) * 1024 ** 2,
        buffer_kib: Number(values.get('buffer_kib')),
        buffer_count: Number(values.get('buffer_count')),
      }})
      setSessionId(next.sessions[0]?.id ?? '')
    })
  }

  return <div className="capture-page">
    <header className="capture-heading">
      <h1>进程 I/O 采集</h1>
      <span className="capture-status" data-state={active?.status}>{active ? sessionStatus[active.status] : '空闲'}</span>
    </header>

    <form id="capture-config" className="capture-panel capture-config" onSubmit={start}>
      <h2>采集配置</h2>
      <fieldset disabled={locksForm}>
        <div className="capture-fields">
          <div className="capture-field">
            <label htmlFor="capture-process">目标进程</label>
            <input value={search} onChange={event => {
              setSearch(event.target.value)
              setTarget(null)
              clearError()
            }} placeholder="搜索进程名称或直接输入 PID" aria-label="搜索进程名称或 PID"/>
            <select id="capture-process" value={target?.key.join(':') ?? (needsSelection ? 'search' : manualPid === null ? '' : 'manual')} onChange={event => {
              if (!event.target.value) setSearch('')
              clearError()
              setTarget(processes.data?.rows.find(row => row.key.join(':') === event.target.value) ?? null)
              setPickedDevices(null)
            }}>
              {needsSelection && <option value="search" disabled>请选择搜索结果</option>}
              <option value="">整设备（不指定进程）</option>
              {manualPid !== null && <option value="manual">手动输入 · PID {manualPid}</option>}
              {target && !processes.data?.rows.some(row => row.key.join(':') === target.key.join(':')) &&
                <option value={target.key.join(':')}>{target.name} · {target.key[0]}</option>}
              {processes.data?.rows.map(row => <option value={row.key.join(':')} key={row.id}>{row.name} · {row.key[0]}</option>)}
            </select>
          </div>
          <div className="capture-field">
            <label htmlFor="capture-device">块设备</label>
            <select id="capture-device" value="" onChange={event => setPickedDevices([...devices, event.target.value])}>
              <option value="">{available.isPending ? '正在识别设备…' : '添加块设备'}</option>
              {addable.map(item => <option value={item.path} key={item.path}>{item.label}</option>)}
            </select>
            <div className="capture-devices">
              {devices.map(path => <button type="button" key={path} onClick={() => setPickedDevices(devices.filter(item => item !== path))}
                aria-label={'移除设备 ' + path}>{path} <span aria-hidden="true">×</span></button>)}
            </div>
          </div>
          <div className="capture-field capture-output-field">
            <label htmlFor="capture-directory">输出目录</label>
            <div className="capture-directory">
              <input id="capture-directory" required value={directory} onChange={event => setDirectory(event.target.value)} placeholder="选择或输入保存目录"/>
              <button type="button" onClick={() => void run(async () => {
                const value = await pickFolder()
                if (typeof value === 'string') setDirectory(value)
              })}>浏览</button>
            </div>
            {alternate && directory !== alternate &&
              <button type="button" title={alternate} onClick={() => setDirectory(alternate)}>
                使用其他磁盘上的可写目录
              </button>}
            {customDirectory !== null && output.data &&
              <button type="button" onClick={() => setDirectory(null)}>恢复默认目录</button>}
            <ErrorNotice error={output.error}/>
          </div>
        </div>
        <div className="capture-options">
          <label><input name="stop_on_target_exit" type="checkbox" defaultChecked disabled={!target && manualPid === null}/> 进程退出时停止</label>
          <label><input name="stop_on_close" type="checkbox"/> 关闭应用时停止</label>
          <label>预留空间 <input key={minimumMiB} name="min_free_mib" aria-label="预留空间 MiB" type="number"
            min={minimumMiB} max={2**43-1} step="1" defaultValue={minimumMiB} required/> MiB</label>
          <label>缓冲区 <input name="buffer_kib" aria-label="缓冲区 KiB" type="number" min="4" max="4096" defaultValue="512" required/> KiB</label>
          <label>缓冲区数 <input name="buffer_count" aria-label="缓冲区数" type="number" min="2" max="32" defaultValue="4" required/></label>
        </div>
      </fieldset>
      <p className="capture-estimate">原始写速率 {rawRate ? `${formatBytes(rawRate)}/s` : '—'} · 剩余可写时长 {timeToReserve == null ? '—' : timeToReserve >= 86400 ? `${(timeToReserve/86400).toFixed(1)} 天` : clock(timeToReserve)}</p>
      <ErrorNotice error={processes.error || available.error}/>
    </form>

    <section className="capture-panel capture-monitor" aria-label="采集监控">
      <div className="capture-chart">
        <div className="capture-section-title"><h2>I/O 速率</h2><div className="capture-controls" aria-label="速率指标">
          <button aria-pressed={metric === 'bytes'} onClick={() => setMetric('bytes')}>吞吐量</button>
          <button aria-pressed={metric === 'count'} onClick={() => setMetric('count')}>IOPS</button>
        </div></div>
        <div className="capture-plot"><ThroughputChart session={session} metric={metric}/></div>
        <div className="capture-legend"><span>读取</span><span>写入</span><span className="capture-scope">{session?.pid ? `PID ${session.pid} · 主线程` : '设备级数据'}</span></div>
      </div>
      <div className="capture-metrics">
        <div className="capture-section-title">
          <h2>会话状态</h2>
          {!!sessions.length && <select aria-label="采集会话" value={session?.id ?? ''} onChange={event => setSessionId(event.target.value)}>
            {sessions.map(item => <option key={item.id} value={item.id}>{item.pid ? `PID ${item.pid}` : '整设备'} · {item.started_at ? new Date(item.started_at * 1000).toLocaleString() : sessionStatus[item.status]}</option>)}
          </select>}
        </div>
        <dl>
          <div><dt>状态</dt><dd>{session ? sessionStatus[session.status] : '等待开始'}</dd></div>
          <div><dt>会话时长</dt><dd className="capture-clock">{clock(elapsed)}</dd></div>
          <div><dt>原始数据</dt><dd>{formatBytes(session?.bytes_written)}</dd></div>
          <div><dt>I/O 事件</dt><dd>{session ? events.toLocaleString() : '—'}</dd></div>
          <div><dt>读取</dt><dd>{session ? `${session.read_count.toLocaleString()} 次 · ${formatBytes(session.read_bytes)}` : '—'}</dd></div>
          <div><dt>写入</dt><dd>{session ? `${session.write_count.toLocaleString()} 次 · ${formatBytes(session.write_bytes)}` : '—'}</dd></div>
          <div><dt>丢失事件</dt><dd>{session?.dropped?.toLocaleString() ?? '—'}</dd></div>
          <div><dt>输出磁盘可用</dt><dd>{formatBytes(session?.free_bytes)}</dd></div>
          <div><dt>目标进程</dt><dd>{session?.target_alive == null ? '—' : session.target_alive ? '运行中' : session.status==='running' ? '已退出 · 设备采集继续' : '已退出'}</dd></div>
          <div><dt>结束原因</dt><dd>{session?.reason ? stopReason[session.reason] ?? session.reason : '—'}</dd></div>
        </dl>
        {session?.reason==='low_disk' && <p role="alert" className="warning">
          输出分区可用空间已达到 {formatBytes(session.options.min_free_bytes)} 停止阈值，
          {session.status==='stopping' ? '正在停止采集。' : '已结束采集。'}
        </p>}
      </div>
    </section>

    <section className="capture-panel capture-actions">
      <div className="capture-section-title">
        <h2>采集与导出</h2>
        <div className="capture-controls">
          <button className="capture-primary" type="submit" form="capture-config" disabled={locksForm || !devices.length || !directory.trim() || needsSelection}>开始采集</button>
          <button disabled={busy || !active || active.status === 'stopping'} onClick={() => void run(async () => {
            if (active) await desktop('long_trace_stop', {id: active.id})
          })}>{active && active.id !== session?.id ? '停止正在进行的采集' : '停止采集'}</button>
        </div>
      </div>
      <ErrorNotice error={captureError}/>
      {/未找到\s*(blktrace|blkparse)/i.test(captureError) &&
        <CopyCommand command="sudo apt install blktrace"/>}
      {/尚未授权块设备采集|sudo: a password is required/.test(captureError) &&
        <div className="muted">请先在终端执行临时授权，再从同一终端以普通用户启动 ReDesk。
          <CopyCommand command="sudo -v"/>
        </div>}
      <p className="muted">转换可在后台运行，可切走再回来查看进度。</p>
      <TraceFeaturesCard features={session?.features}/>
      <div className="capture-exports">
        <div className="capture-export">
          <div><h3>原始采集文件</h3><p>{formatBytes(session?.bytes_written)} · {(session?.devices ?? devices).join('、') || '待选择设备'}</p></div>
          <p className="capture-path" title={session?.raw_path || directory}>{session?.raw_path || directory || '等待设置输出目录'}</p>
          <button disabled={busy || !session} onClick={() => void run(async () => {
            if (session) await desktop('long_trace_open', {id: session.id, kind: 'raw'})
          })}>打开原始目录</button>
        </div>
        <div className="capture-export">
          <div><h3>MQSim 格式文件</h3><p>{conversion ? exportStatus[conversion.status] : '等待采集结果'}{conversion?.status === 'done' ? ` · ${conversion.rows.toLocaleString()} 条` : ''}{session?.pid ? ` · PID ${session.pid}` : ''}</p></div>
          <div className="capture-progress">
            <progress aria-label="MQSim 转换进度" max={100} value={progress}/><span>{progress}%</span>
          </div>
          {conversion?.paths.map((path)=><p className="capture-path" key={path} title={path}>{path}</p>)}
          <ErrorNotice error={conversion?.error}/>
          <div className="capture-controls">
            <button disabled={busy || session?.status !== 'stopped' || !!session.dropped || !session.bytes_written || conversion?.status === 'running' || conversion?.status === 'done'} onClick={() => void run(async () => {
              if (session) await desktop('long_trace_convert', {id: session.id})
            })}>{conversion?.status === 'failed' ? '重试转换' : '转换为 MQSim'}</button>
            <button disabled={busy || conversion?.status !== 'done'} onClick={() => void run(async () => {
              if (session) await desktop('long_trace_open', {id: session.id, kind: 'mqsim'})
            })}>打开 MQSim 目录</button>
          </div>
        </div>
        {session && <FioExport key={session.id} session={session}/>}
      </div>
    </section>
  </div>
}
