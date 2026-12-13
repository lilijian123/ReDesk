import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Pause, Play } from 'lucide-react'
import { ErrorNotice, Panel } from '../components/ui'
import { formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'

import type { ReplayFrame, ReplayIncident } from '../lib/contracts'

const clock = (time:number) => new Date(time*1000).toLocaleTimeString()
const eventName = (item:ReplayIncident) => item.kind==='memory' ? '内存压力' : '目录突增'
const nearby = (samples:ReplayFrame[], time:number) => samples.reduce((best, sample, index)=>
  Math.abs(sample.timestamp-time)<Math.abs(samples[best].timestamp-time) ? index : best,0)
const offsetLabel = (time:number, origin:number) => {
  const seconds = Math.round(time-origin)
  return (seconds>0?'+':'')+seconds+' s'
}
function ReplayDetail({event}: {event:ReplayIncident}) {
  const [position,setPosition] = useState(()=>nearby(event.samples,event.timestamp))
  const [playing,setPlaying] = useState(false)
  const last = event.samples.length-1
  const current = Math.min(position,last)
  const frame = event.samples[current]
  useEffect(()=>{
    if (!playing || current>=last) return
    const timer = window.setTimeout(()=>setPosition(current+1),250)
    return ()=>window.clearTimeout(timer)
  },[current,last,playing])
  function seek(index:number) { setPlaying(false);setPosition(index) }
  return <div className="stack">
    <div className="row">
      <strong>{eventName(event)} · {clock(event.timestamp)}</strong>
      {event.pending && <span className="datum" role="status">仍在记录</span>}
      {event.growth && <span className="muted diag-path" title={event.growth.path}>{event.growth.path} · +{formatBytes(event.growth.growth_bytes)}</span>}
    </div>
    {frame ? <>
      <div style={{height:215,minWidth:0}} role="img" aria-label="内存和 I/O 压力 PSI 曲线">
        <ResponsiveContainer>
          <LineChart data={event.samples} margin={{top:8,right:16,bottom:4,left:0}}>
            <CartesianGrid stroke="var(--line)" vertical={false}/>
            <XAxis dataKey="timestamp" type="number" domain={['dataMin','dataMax']} tickFormatter={(t:number)=>offsetLabel(t,event.timestamp)}/>
            <YAxis width={52} tickFormatter={(n:number)=>n+'%'}/>
            <Tooltip labelFormatter={(time)=>offsetLabel(Number(time),event.timestamp)}/>
            <ReferenceLine x={event.timestamp} stroke="var(--warning)" strokeDasharray="4 3"/>
            <ReferenceLine x={frame.timestamp} stroke="var(--muted)"/>
            <Line name="内存 PSI" dataKey="memory" stroke="var(--accent)" dot={false} isAnimationActive={false}/>
            <Line name="I/O PSI" dataKey="io" stroke="#bd7b27" dot={false} isAnimationActive={false}/>
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="row">
        <button type="button" disabled={last<1} aria-label={playing&&current<last?'暂停回放':'播放回放'} onClick={()=>{
          if (playing&&current<last) setPlaying(false)
          else {if(current>=last)setPosition(0);setPlaying(true)}
        }}>{playing&&current<last?<Pause size={16}/>:<Play size={16}/>}</button>
        <input className="diag-scrubber" aria-label="回放进度" aria-valuetext={offsetLabel(frame.timestamp,event.timestamp)} type="range" min={0} max={Math.max(0,last)} value={current} onChange={(e)=>seek(Number(e.target.value))}/>
        <button type="button" onClick={()=>seek(nearby(event.samples,event.timestamp))}>事件点</button>
        <span className="datum">{offsetLabel(frame.timestamp,event.timestamp)}</span>
      </div>
      <div className="row">
        <span className="datum diag-legend">内存 PSI <strong>{frame.memory==null?'—':frame.memory.toFixed(1)+'%'}</strong></span>
        <span className="datum diag-legend" data-series="io">I/O PSI <strong>{frame.io==null?'—':frame.io.toFixed(1)+'%'}</strong></span>
      </div>
      <section aria-label="同期写入进程">
        <h3>同期写入 · 最近采样区间</h3>
        {frame.writers.length ? <ul>{frame.writers.map(writer=><li className="row" key={writer.pid}>
          <Link to={'/memory?pid='+writer.pid+'&created='+writer.created}>{writer.name} · {writer.pid}</Link>
          <strong>{formatBytes(writer.bytes)}</strong>
        </li>)}</ul> : <p className="muted">这一段没有可见的进程写入样本。</p>}
      </section>
    </> : <p className="muted">这一段没有采样数据。</p>}
    {event.growth && event.growth.suspects.length>0 && <section aria-label="目录增长证据">
      <h3>目录增长证据</h3>
      <ul>{event.growth.suspects.map(item=><li className="row" key={item.key.join(':')}>
        <Link to={'/memory?pid='+item.key[0]+'&created='+item.key[1]}>{item.name} · {item.key[0]}</Link>
        <span className={item.evidence==='trace'?'datum':'muted'}>
          {item.evidence==='trace'?'追踪命中 · '+item.path_count+' 个文件':'仅同期写入'}
        </span>
      </li>)}</ul>
    </section>}
  </div>
}

export function IncidentsPage() {
  const query = useQuery({queryKey:['incident-replay'],queryFn:()=>desktop('incident_replay'),refetchInterval:2000})
  const [selected,setSelected] = useState('')
  const items = query.data?.events??[]
  const event = items.find(item=>item.id===selected)??items[0]
  return <><h1>异常回放</h1><ErrorNotice error={query.error}/>
    <Panel title="事件">
      {query.isPending ? <p role="status">正在读取…</p> : !query.data?.supported && !query.error ?
        <p className="muted">当前环境未启用 Linux 原生监测。</p> : !items.length ?
        <p className="muted">本次运行暂无异常。检测到内存压力或监测目录突增时会在此出现。</p> :
        <div className="diag-event-list" role="group" aria-label="选择事件">{items.map(item=><button key={item.id} type="button" aria-pressed={item.id===event?.id}
          onClick={()=>setSelected(item.id)}>{eventName(item)} · {clock(item.timestamp)}</button>)}</div>}
    </Panel>
    {event && <Panel title="事件回放"><ReplayDetail key={event.id} event={event}/></Panel>}
  </>
}
