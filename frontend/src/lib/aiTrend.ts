import type { AiSample, Point } from './contracts'
import { formatBytes } from './format'

export type Resource = 'rss'|'cpu'|'io'
export const labels = {rss:'内存 RSS',cpu:'CPU 利用率',io:'磁盘 I/O'}

export function known(value?:number|null):value is number {
  return value!=null && Number.isFinite(value) && value>=0
}

export function percent(value?:number|null) {
  if (!known(value)) return '—'
  return value>0 && value<0.005 ? '<0.01%' : value.toFixed(2)+'%'
}

export function resourceValue(metric:Resource, value?:number|null) {
  if (!known(value)) return '—'
  if (metric==='cpu') return percent(value)
  if (value>0 && value<0.05) return metric==='io' ? '<0.1 B/s' : '<0.1 B'
  return formatBytes(value)+(metric==='io' ? '/s' : '')
}

function total(read?:number|null, write?:number|null) {
  return known(read) && known(write) && known(read+write) ? read+write : null
}

// A common unit makes adjacent ticks comparable at e.g. the MiB/GiB boundary.
const precise = new Intl.NumberFormat('zh-CN',{maximumSignificantDigits:4})
export function plotFormatter(metric:Resource,peak:number) {
  if (metric==='cpu') return percent
  const units = ['B','KiB','MiB','GiB','TiB']
  const power = Math.min(units.length-1,Math.floor(Math.log2(Math.max(1,peak))/10))
  const suffix = ' '+units[power]+(metric==='io' ? '/s' : '')
  return (value:number)=>precise.format(value/1024**power)+suffix
}

// Only use this snapshot's elapsed time axis. rss_recent starts at a different instant.
export function resources({trends,metrics}:AiSample) {
  function series(points:Point[]=[]):Point[] {
    return points.filter(([at])=>known(at)).map(([at,value])=>[at,known(value) ? value : null])
  }
  const read = new Map(series(trends.read_bps)), write = new Map(series(trends.write_bps))
  const times = [...new Set([...read.keys(),...write.keys()])].sort((a,b)=>a-b)
  const io:Point[] = times.map(at=>[at,total(read.get(at),write.get(at))])
  return {
    rss:{value:metrics.rss,points:series(trends.rss)},
    cpu:{value:metrics.cpu_percent,points:series(trends.cpu_percent)},
    io:{value:total(metrics.read_bps,metrics.write_bps),points:io},
  }
}

type Reading = [number,number]
export function segments(points:Point[]) {
  const runs:Reading[][] = []
  let run:Reading[] = []
  for (const [at,value] of points) {
    if (!known(value)) { run=[]; continue }
    if (!run.length) runs.push(run)
    run.push([at,value])
  }
  return runs
}

// Mirrors AnalysisHistory._findings: only the uninterrupted tail counts.
// A downsampled summary cannot prove that intermediate readings never fell.
export function sustainedGrowth(tail:Reading[],points:Point[],sampleCount:number) {
  if (sampleCount!==points.length || tail.length<6 || !known(points.at(-1)?.[1])) return false
  const [start,first] = tail[0], [end,last] = tail[tail.length-1]
  if (end-start<30 || last-first<1024**2) return false
  let rising = 0
  for (let i=1;i<tail.length;i++) {
    const [time,value] = tail[i], [previousTime,previous] = tail[i-1]
    if (time<=previousTime || value<previous) return false
    if (value>previous) rising++
  }
  return rising >= (tail.length-1)*0.8
}

// Keep distant cgroup limits in the legend instead of flattening the RSS curve.
export function scale(metric:Resource,values:number[],limits:number[]) {
  const bottom = Math.min(...values), top = Math.max(...values)
  const nearby = limits.filter(value=>value>=bottom/2 && value<=top*1.5)
  const low = Math.min(bottom,...nearby), high = Math.max(top,...nearby)
  const pad = Math.max((high-low)*0.1,high*0.025,metric==='cpu' ? 0.02 : 1)
  const min = Math.max(0,low-pad), max = metric==='cpu' && high<=100 ? Math.min(100,high+pad) : high+pad
  return {ticks:[max,(min+max)/2,min],y:(value:number)=>100*(max-value)/(max-min)}
}
