import type { PressureGuardState } from '../lib/contracts'
import { formatBytes } from '../lib/format'

type Action = PressureGuardState['events'][number]
const clock = (at:number)=>new Date(at*1000).toLocaleTimeString()
export const actionLabel = (e:Action)=>(e.mode==='shadow'?'演练':'实控')+(e.action==='apply'?'收紧':'恢复')
const detail = (e:Action)=>[
  clock(e.timestamp),actionLabel(e),e.name+' · PID '+e.key[0],
  e.threshold!=null?'阈值 '+e.threshold+'%':null,
  e.action==='apply' && e.trigger_some!=null?'触发 '+e.trigger_some.toFixed(2)+'%':null,
  e.duration_seconds!=null?'持续 '+e.duration_seconds.toFixed(1)+' 秒':null,
].filter(Boolean).join(' · ')

// Place the trace and actions on one wall-clock axis. Do not bridge missing
// reads, a paused sampler, or a clock reset; never infer PSI from an action.
export function GuardCurve({guard,compact=false,entries=guard.samples??[]}:{guard:PressureGuardState;compact?:boolean;entries?:[number,number|null][]}) {
  let startIndex=0
  for(let i=1;i<entries.length;i++) if(entries[i][0]<entries[i-1][0]) startIndex=i
  const samples=entries.slice(startIndex)
  if(!samples.length) return compact?null:<p className="muted">等待护栏采样。</p>
  const start=samples[0][0], last=samples.at(-1)![0]
  const events=guard.events.filter(e=>e.timestamp>=start && e.timestamp<=last+2.5)
  const end=Math.max(last,start+0.001,...events.map(e=>e.timestamp))
  const max=Math.max(1,guard.config.threshold,...samples.map(s=>s[1]??0))
  const w=400, h=compact?44:100
  const x=(t:number)=>6+(w-12)*(t-start)/(end-start)
  const y=(v:number)=>h-6-(h-16)*v/max
  const segments:[number,number][][]=[]
  let segment:[number,number][]=[]
  samples.forEach(([at,v],i)=>{
    if(v===null || (i && at-samples[i-1][0]>2.5)) segment=[]
    if(v===null)return
    if(!segment.length)segments.push(segment)
    segment.push([x(at),y(v)])
  })
  return <>
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} preserveAspectRatio="none" role="img" aria-label="内存 PSI 与治理动作">
      <line x1="6" x2={w-6} y1={y(guard.config.threshold)} y2={y(guard.config.threshold)} stroke="currentColor" opacity=".45" strokeDasharray="3 4"><title>当前阈值 {guard.config.threshold}%</title></line>
      {segments.map((part,i)=>part.length===1?<circle key={i} cx={part[0][0]} cy={part[0][1]} r={2} fill="currentColor"/>:
        <polyline key={i} points={part.map(p=>p.join(',')).join(' ')} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"/>)}
      {events.map((e,i)=><g key={i} data-mode={e.mode??'live'} transform={`translate(${x(e.timestamp)},0)`}>
        <title>{detail(e)}</title>
        <line y1="7" y2={h-3} stroke={e.mode==='shadow'?'#9a6b16':'#3077a1'} strokeDasharray={e.mode==='shadow'?'3 2':undefined}/>
        <path d={e.action==='apply'?'M-4,2 L4,2 L0,9 Z':'M-4,9 L4,9 L0,2 Z'} fill={e.mode==='shadow'?'#9a6b16':'#3077a1'}/>
      </g>)}
    </svg>
    {!compact && <small>{clock(start)} 至 {clock(end)} · 纵轴 0–{max.toFixed(1)}% · 横虚线为当前阈值</small>}
  </>
}
export function GuardTimeline({guard}:{guard:PressureGuardState}) {
  const active=guard.shadow_active??guard.active
  return <section aria-label="治理时间线">
    <h3>内存 PSI 与治理动作</h3>
    <GuardCurve guard={guard}/>
    <p className="muted">▼ 收紧，▲ 恢复；竖虚线为演练，竖实线为实控。保留本次运行最近 120 个护栏采样和 20 条动作，缺测处断线。</p>
    {active && <p role="status">{guard.shadow_active?'演练中，未写入':'实控中'} · {active.name} · PID {active.key[0]} · 已持续 {Math.max(0,(guard.samples?.at(-1)?.[0]??active.timestamp)-active.timestamp).toFixed(1)} 秒</p>}
    {guard.events.length?<ol className="memory-event-list">{guard.events.map((e,i)=><li key={i}>
      <strong>{detail(e)}</strong>
      <span>{e.reason} · {e.mode==='shadow'?'拟议':'接管时'} memory.high {formatBytes(e.high_bytes)}</span>
    </li>)}</ol>:<p className="muted">本次运行还没有治理动作。</p>}
  </section>
}
