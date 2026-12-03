import { useEffect, useRef } from 'react'
import { init, use } from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { Point } from '../lib/contracts'
import { formatBytes } from '../lib/format'

use([LineChart, GridComponent, TooltipComponent, CanvasRenderer])

export default function PerformanceChart({points, metric}: {points:Point[]; metric:string}) {
  const element = useRef<HTMLDivElement>(null)
  const chart = useRef<ReturnType<typeof init> | null>(null)
  useEffect(()=>{
    const node = element.current!
    const instance = init(node)
    chart.current = instance
    const resize = new ResizeObserver(()=>instance.resize())
    resize.observe(node)
    return ()=>{resize.disconnect(); instance.dispose(); chart.current=null}
  },[])
  useEffect(()=>{
    const start = points[0]?.[0] ?? 0
    chart.current?.setOption({
      animation:false, tooltip:{trigger:'axis'}, grid:{left:84,right:24,top:18,bottom:32},
      xAxis:{type:'value',axisLabel:{formatter:'{value}s',color:'#8396a9'}},
      yAxis:{type:'value',axisLabel:{color:'#8396a9',formatter:(value:number)=>metric==='cpu_percent' ? value+'%' : formatBytes(value)+(metric.endsWith('_bps')?'/s':'')}},
      series:[{type:'line',name:metric,showSymbol:false,lineStyle:{color:'#39a89d'},data:points.map(([x,y])=>[Math.round((x-start)*10)/10,y])}],
    })
  },[points,metric])
  return <div ref={element} style={{height:240}} role="img" aria-label="进程资源趋势"/>
}
