import { memo } from 'react'
import './shared.css'

// Missing samples terminate a segment; a single measurement is not yet a trend.
export const Sparkline = memo(function Sparkline({values,label}: {values:readonly (number|null)[]; label:string}) {
  const samples = values.filter((value):value is number=>value!==null && Number.isFinite(value))
  if (!samples.length) return <span className="rd-sparkline rd-no-samples" role="img" aria-label={label+' · 暂无数据'}>暂无数据</span>
  const low = Math.min(...samples), high = Math.max(...samples)
  const segments: [number,number][][] = []
  let segment: [number,number][] = []
  values.forEach((value,index)=>{
    if (value===null || !Number.isFinite(value)) { segment=[]; return }
    if (!segment.length) segments.push(segment)
    const x = values.length===1 ? 90 : 2+176*index/(values.length-1)
    const y = low===high ? 16 : 29-26*(value-low)/(high-low)
    segment.push([x,y])
  })
  return <svg className="rd-sparkline" role="img" aria-label={label} viewBox="0 0 180 32" preserveAspectRatio="none">
    {segments.map((points,i)=>points.length===1
      ? <circle key={i} cx={points[0][0]} cy={points[0][1]} r="2.1" fill="currentColor"/>
      : <polyline key={i} points={points.map(([x,y])=>x.toFixed(2)+','+y.toFixed(2)).join(' ')}
          fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke"/>)}
  </svg>
})
