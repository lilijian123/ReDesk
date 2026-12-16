import { Fragment, useId, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { AdvancedOptions } from './AdvancedOptions'
import { AiMetricCard } from './AiMetricCard'
import { known, labels, percent, plotFormatter, resources, resourceValue, scale, segments, sustainedGrowth,
  type Resource } from '../lib/aiTrend'
import type { AiSample, Point, PressureSample } from '../lib/contracts'
import './AiTrendChart.css'

type Props = {
  sample:AiSample; capturedAt?:number; memoryHigh?:number|null; memoryMax?:number|null; guardTimes?:number[]
}
const metrics = ['rss','cpu','io'] as const
const tabs = {rss:'内存',cpu:'CPU',io:'I/O'}

function pressure(values?:PressureSample['memory']) {
  return values ? 'some '+percent(values.some)+' · full '+percent(values.full) : '—'
}

function currentLimits({memoryHigh,memoryMax}:Props) {
  return [
    {value:memoryHigh,label:'当前软限额',type:'high'},
    {value:memoryMax,label:'当前硬限额',type:'max'},
  ].flatMap(item=>known(item.value) && item.value>0 ? [{...item,value:item.value}] : [])
}

export function AiResourceOverview(props:Props) {
  const {sample} = props
  const data = resources(sample)
  const {metrics:m,system_pressure:psi} = sample
  const [active,setActive] = useState<Resource>('rss')
  const id = useId()
  function switchTab(event:KeyboardEvent<HTMLButtonElement>, index:number) {
    const next = ({ArrowRight:(index+1)%3,ArrowLeft:(index+2)%3,Home:0,End:2} as Record<string,number>)[event.key]
    if (next===undefined) return
    event.preventDefault()
    setActive(metrics[next])
    event.currentTarget.parentElement?.querySelectorAll('button')[next].focus()
  }
  return <div className="ai-resources">
    <section aria-label="资源概览">
      <h3>资源概览</h3>
      <div className="ai-metric-list">
        {metrics.map(metric=><AiMetricCard key={metric} metric={metric} {...data[metric]}/>)}
      </div>
      <AdvancedOptions title="更多资源指标">
        <dl className="ai-resource-details">
          <dt>私有内存 USS</dt><dd>{resourceValue('rss',m.uss)}</dd>
          <dt>线程数量</dt><dd>{known(m.threads) ? m.threads : '—'}</dd>
          <dt>读取速率</dt><dd>{resourceValue('io',m.read_bps)}</dd>
          <dt>写入速率</dt><dd>{resourceValue('io',m.write_bps)}</dd>
          <dt>系统内存 PSI · avg10</dt><dd>{pressure(psi?.memory)}</dd>
          <dt>系统 I/O PSI · avg10</dt><dd>{pressure(psi?.io)}</dd>
          <dt>cgroup v2</dt><dd><bdi>{sample.cgroup_v2 || '—'}</bdi></dd>
          {currentLimits(props).map(item=><Fragment key={item.type}>
            <dt>{item.label}</dt><dd>{resourceValue('rss',item.value)}</dd>
          </Fragment>)}
        </dl>
        <p className="ai-resource-note">磁盘 I/O 为读取和写入速率之和，缺少任一项时不合计。</p>
      </AdvancedOptions>
    </section>
    <section className="ai-trend" data-resource={active} aria-label="资源趋势">
      <div className="ai-trend-heading">
        <h3>资源趋势</h3>
        <div role="tablist" aria-label="选择资源指标">
          {metrics.map((metric,index)=><button key={metric} type="button" role="tab" id={id+metric}
            aria-selected={active===metric} aria-controls={id} tabIndex={active===metric ? 0 : -1}
            onKeyDown={event=>switchTab(event,index)} onClick={()=>setActive(metric)}>{tabs[metric]}</button>)}
        </div>
      </div>
      <div role="tabpanel" id={id} aria-labelledby={id+active}>
        <TrendPlot key={active+':'+(props.capturedAt ?? sample.captured_at)} {...props} metric={active} points={data[active].points}/>
      </div>
    </section>
  </div>
}

const seconds = (value:number)=>Number(value.toFixed(2))+' 秒'
const clock = (unix:number)=>new Date(unix*1000).toTimeString().slice(0,8)

function TrendPlot(props:Props & {metric:Resource; points:Point[]}) {
  const {sample,metric,points,capturedAt=sample.captured_at,guardTimes=[]} = props
  const [focus,setFocus] = useState<number|null>(null)
  const runs = segments(points), readings = runs.flat()
  const span = Math.max(known(sample.window_seconds) ? sample.window_seconds : 0,points.at(-1)?.[0] ?? 0)
  if (readings.length<2 || !span) return <div className="ai-trend-empty">
    {readings.length===0 ? '暂无有效样本' : readings.length===1 ? '仅有 1 个有效样本，暂无法判断趋势' : '采样时间不足'}
  </div>

  const limits = metric==='rss' ? currentLimits(props) : []
  const window = known(capturedAt) && capturedAt>0 && known(sample.window_seconds) && sample.window_seconds>0
    ? {start:capturedAt-sample.window_seconds,end:capturedAt} : null
  const guards = !window ? [] : [...new Set(guardTimes)]
    .filter(time=>known(time) && time>=window.start && time<=window.end).sort((a,b)=>a-b)
    .map(time=>({time,at:time-window.start}))
  const peak = readings.reduce((best,p)=>p[1]>best[1] ? p : best)
  const tail = runs[runs.length-1]
  const growth = metric==='rss' && sustainedGrowth(tail,points,sample.sample_count)
  const {ticks,y} = scale(metric,readings.map(([,value])=>value),limits.map(item=>item.value))
  const x = (t:number)=>100*t/span
  const format = plotFormatter(metric,peak[1])
  const last = points.length-1
  const current = Math.min(focus ?? last,last)
  const [at,value] = points[current]
  const readout = (window ? clock(window.start+at)+' · ' : '')+'+'+seconds(at)+' · '+(known(value) ? format(value) : '暂无数据')

  function inspectPointer(event:PointerEvent<HTMLDivElement>) {
    const {left,width} = event.currentTarget.getBoundingClientRect()
    if (!width) return
    const time = span*(event.clientX-left)/width
    setFocus(points.reduce((best,[t],index)=>Math.abs(time-t)<Math.abs(time-points[best][0]) ? index : best,0))
  }
  function inspectKey(event:KeyboardEvent<HTMLDivElement>) {
    const next = ({Home:0,End:last,ArrowRight:current+1,ArrowUp:current+1,
      ArrowLeft:current-1,ArrowDown:current-1} as Record<string,number>)[event.key]
    if (next===undefined) return
    event.preventDefault()
    setFocus(Math.max(0,Math.min(next,last)))
  }
  return <>
    <div className="ai-trend-plot">
      <div className="ai-trend-readout" data-inspecting={focus!==null}>
        <span>{sample.sample_count>points.length ? '展示点峰值' : '峰值'} <strong>{format(peak[1])}</strong></span>
        <span>{focus!==null ? readout : '采样后 '+seconds(peak[0])}</span>
      </div>
      <div aria-hidden="true" className="ai-trend-y">
        {ticks.map((tick,i)=><span key={i}>{format(tick)}</span>)}
      </div>
      <div className="ai-trend-graph" role="slider" tabIndex={0}
        aria-label={labels[metric]+' 采样点'} aria-valuemin={1} aria-valuemax={points.length}
        aria-valuenow={current+1} aria-valuetext={readout}
        onPointerMove={inspectPointer} onPointerDown={inspectPointer}
        onPointerLeave={event=>{if (event.pointerType==='mouse') setFocus(null)}}
        onFocus={()=>setFocus(index=>index ?? last)} onBlur={()=>setFocus(null)} onKeyDown={inspectKey}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {growth && <rect className="ai-trend-growth" x={x(tail[0][0])} width={x(tail[tail.length-1][0])-x(tail[0][0])} height="100"/>}
          {[0,50,100].map(tick=><line key={tick} x1="0" x2="100" y1={tick} y2={tick}/>)}
          {limits.map(item=>y(item.value)>=0 && y(item.value)<=100 &&
            <line key={item.type} className="ai-trend-limit" data-limit={item.type} x1="0" x2="100" y1={y(item.value)} y2={y(item.value)}/>)}
          {guards.map(event=><line key={event.time} className="ai-trend-guard" x1={x(event.at)} x2={x(event.at)} y1="0" y2="100"/>)}
          {runs.map((run,i)=>run.length===1
            ? <line key={i} className="ai-trend-single" x1={x(run[0][0])} x2={x(run[0][0])} y1={y(run[0][1])} y2={y(run[0][1])}/>
            : <polyline key={i} points={run.map(([t,v])=>x(t)+','+y(v)).join(' ')}/>)}
          {focus!==null && <line className="ai-trend-guide" x1={x(at)} x2={x(at)} y1="0" y2="100"/>}
        </svg>
        <span className="ai-trend-dot" style={{left:x(peak[0])+'%',top:y(peak[1])+'%'}}/>
        {focus!==null && known(value) && <span className="ai-trend-dot ai-trend-cursor" style={{left:x(at)+'%',top:y(value)+'%'}}/>}
      </div>
      <div className="ai-trend-x"><span>采样开始</span><span>{seconds(span)}</span></div>
    </div>
    {(growth || limits.length>0 || guards.length>0) && <div className="ai-trend-notes">
      {growth && <span className="ai-growth-note">RSS 持续增长 · {seconds(tail[0][0])} 至 {seconds(tail[tail.length-1][0])}</span>}
      {guards.map(({time})=><span className="ai-guard-note" key={time}>护栏介入 {clock(time)}</span>)}
      {limits.map(({label,value,type})=><span key={type} data-limit={type}>{label} {resourceValue('rss',value)}
        {y(value)<0 ? '（图上方）' : y(value)>100 ? '（图下方）' : ''}</span>)}
      {limits.length>0 && <p>当前 cgroup 限额仅供参考，进程 RSS 不等于组内存用量。</p>}
    </div>}
  </>
}
