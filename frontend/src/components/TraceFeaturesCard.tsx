import { useState } from 'react'
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis } from 'recharts'
import type { TraceFeatures } from '../lib/contracts'

const buckets = ['≤4 KiB', '4–16 KiB', '16–64 KiB', '≥64 KiB']
const count = (number:number) => number.toLocaleString()
const tooltipStyle = {background:'var(--panel)',borderColor:'var(--line)',color:'var(--text)'}

export function TraceFeaturesCard({features}: {features?:TraceFeatures|null}) {
  const [device,setDevice] = useState('')
  const devices = [...new Set([...Object.keys(features?.queue_depth??{}), ...Object.keys(features?.device_features??{}),
    ...(features?.lba.map((point)=>point.device)??[])])].sort()
  const current = devices.includes(device) ? device : devices[0]
  const distribution = current && features?.device_features ? features.device_features[current] : features
  const reads = distribution?.reads??0, writes = distribution?.writes??0
  const total = reads+writes
  const ratio = total ? reads/total : 0
  const sizes = buckets.map((range,index)=>({range,requests:distribution?.sizes[index]??0}))
  const offsets = distribution?.lba.filter((point)=>point.device===current)
    .map((point)=>({...point,lba:Number(point.sector)}))??[]
  const depth = current ? features?.queue_depth?.[current] : undefined
  return <section className="trace-features" aria-label="I/O 特征预览">
    <div className="row">
      <h3>I/O 特征预览</h3>
      {devices.length>1 && <select aria-label="I/O 特征预览设备" value={current} onChange={(event)=>setDevice(event.target.value)}>
        {devices.map((item)=><option key={item}>{item}</option>)}
      </select>}
    </div>
    {total===0 && !depth && <p className="muted">暂无可预览的块 I/O 记录</p>}
    {total>0 && <>
      <p>读 {count(reads)}（{(ratio*100).toFixed(1)}%） · 写 {count(writes)}（{((1-ratio)*100).toFixed(1)}%）</p>
      <div className="trace-ratio" aria-hidden="true">
        <span style={{width:(ratio*100)+'%'}}/>
      </div>
      <div className="trace-feature-charts">
        <figure aria-label="块大小分布">
          <figcaption>块大小分布</figcaption>
          <ResponsiveContainer width="100%" height={145}>
            <BarChart data={sizes} margin={{left:0,right:4,top:6,bottom:0}}>
              <CartesianGrid stroke="var(--line)" vertical={false}/>
              <XAxis dataKey="range" fontSize={10} stroke="var(--muted)"/>
              <YAxis allowDecimals={false} width={34} fontSize={10} stroke="var(--muted)"/>
              <Tooltip contentStyle={tooltipStyle} formatter={(value)=>[value,'请求数']}/>
              <Bar dataKey="requests" fill="var(--accent)" isAnimationActive={false}/>
            </BarChart>
          </ResponsiveContainer>
        </figure>
        <figure aria-label="抽样 LBA 偏移分布">
          <figcaption>抽样 LBA 偏移 · {offsets.length} 个样本</figcaption>
          <ResponsiveContainer width="100%" height={145}>
            <ScatterChart margin={{left:0,right:8,top:6,bottom:6}}>
              <CartesianGrid stroke="var(--line)"/>
              <XAxis type="number" dataKey="seconds" name="采集时间" unit=" s" fontSize={10} stroke="var(--muted)"/>
              <YAxis type="number" dataKey="lba" name="LBA" width={49} fontSize={10} stroke="var(--muted)"/>
              <Tooltip contentStyle={tooltipStyle}/>
              <Scatter data={offsets.filter((point)=>point.read)} name="读" fill="var(--accent)" isAnimationActive={false}/>
              <Scatter data={offsets.filter((point)=>!point.read)} name="写" fill="var(--warning)" isAnimationActive={false}/>
            </ScatterChart>
          </ResponsiveContainer>
        </figure>
      </div>
    </>}
    {depth ? <figure aria-label="设备队列深度趋势">
      <figcaption>{depth.basis==='D' ? '设备在途深度 · D → C' :
        '队列深度 · Q/I → C（降级，含排队时间，起点 '+depth.basis+'）'} · {current}</figcaption>
      <p>整体平均 QD {depth.avg_qd.toFixed(2)} · 最大 QD {count(depth.max_qd)} · 每 {depth.window_seconds} 秒分桶</p>
      <ResponsiveContainer width="100%" height={145}>
        <LineChart data={depth.windows} margin={{left:0,right:8,top:6,bottom:6}}>
          <CartesianGrid stroke="var(--line)" vertical={false}/>
          <XAxis dataKey="seconds" name="窗口起点" unit=" s" fontSize={10} stroke="var(--muted)"/>
          <YAxis type="number" width={35} fontSize={10} stroke="var(--muted)"/>
          <Tooltip contentStyle={tooltipStyle} formatter={(value,name)=>[Number(value).toFixed(2),name]}/>
          <Legend/>
          <Line type="stepAfter" dataKey="avg_qd" name="平均 QD" stroke="var(--accent)" dot={{r:2}} isAnimationActive={false}/>
          <Line type="stepAfter" dataKey="max_qd" name="峰值 QD" stroke="var(--warning)" strokeDasharray="4 3" dot={{r:2}} isAnimationActive={false}/>
        </LineChart>
      </ResponsiveContainer>
      {(depth.unmatched_starts>0 || depth.unmatched_completions>0 || depth.late_events>0) &&
        <p className="muted">观察边界或匹配缺口 · 未配对起点 {count(depth.unmatched_starts)} ·
          未配对完成 {count(depth.unmatched_completions)} · 迟到事件 {count(depth.late_events)}</p>}
    </figure> : total>0 && <p className="muted">缺少可配对的起点与完成事件，队列深度不可用。</p>}
  </section>
}
