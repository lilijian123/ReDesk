/** Reduced, shareable metrics from a single final fio JSON / JSON+ report.
 * fio's JSON bw is always in units of 1024 B/s; JSON+ bins are bucket midpoints.
 * https://fio.readthedocs.io/en/latest/fio_doc.html#json-output
 */
export const MAX_FIO_BYTES = 8 * 1024 ** 2
type Obj = Record<string, unknown>
type N = number | null
const obj = (v:unknown):Obj => v && typeof v==='object' && !Array.isArray(v) ? v as Obj : {}
const value = (v:unknown):N => typeof v==='number' && Number.isFinite(v) && v>=0 && v<=Number.MAX_SAFE_INTEGER ? v : null
const integer = (v:unknown):N => Number.isSafeInteger(v) ? value(v) : null
const scale = (n:N,factor:number):N => n===null ? null : value(n*factor)
const uniq = (list:string[])=>[...new Set(list)]
type Settings = Record<string,string>
type Direction = 'read'|'write'
type Histogram = Map<number,number>
type Metrics = {ios:N;iops:N;bytesPerSecond:N;runtimeMs:N;p95Us:N;p99Us:N}
type Measured = Metrics & {bins:Histogram|null}
type FioJob = {read:Measured;write:Measured;settings:Settings;trim:boolean}
export type FioReport = {version:string|null;jobs:FioJob[]}
type Summary = {version:string|null;records:number;selection:number|null;read:Metrics;write:Metrics;
  readPercent:N;settings:Settings;jobSettings:Settings[];notes:string[]}

// Never retain filenames, directories, free-form job names, command lines or engine-library paths.
const numeric=/^\d+(?:\.\d+)?(?:[kmgt]i?b?|[muns]?s|h|%)?(?:[,/:\-]\d+(?:\.\d+)?(?:[kmgt]i?b?|[muns]?s|h|%)?)*$/i
const options:Record<string,RegExp>={
  rw:/^(?:rand)?(?:read|write|rw|trim|trimwrite)(?::\d+)?$|^readwrite$/,
  ioengine:/^(?:sync|psync|vsync|pvsync2?|libaio|io_uring(?:_cmd)?|posixaio|mmap|windowsaio|solarisaio|libpmem|pmemblk|libzbc|null|rbd|rados|gfapi|filecreate|filestat|filedelete|nfs|xnvme|sg|spdk|net|netsplice)$/,
  bs:numeric,bsrange:numeric,bssplit:numeric,blocksize:numeric,blocksize_range:numeric,blocksize_unaligned:/^[01]$/,
  iodepth:numeric,numjobs:numeric,direct:/^[01]$/,buffered:/^[01]$/,runtime:numeric,ramp_time:numeric,
  time_based:/^[01]$/,size:numeric,io_size:numeric,rwmixread:numeric,rwmixwrite:numeric,rate:numeric,rate_iops:numeric,percentage_random:numeric,
  randseed:numeric,randrepeat:/^[01]$/,norandommap:/^[01]$/,random_generator:/^(tausworthe|lfsr|tausworthe64)$/,
  group_reporting:/^[01]$/,kb_base:/^(?:1000|1024)$/,loops:numeric,fsync:numeric,fdatasync:numeric,
}
function safeSettings(global:Obj,local:Obj):Settings {
  const effective=(key:string)=>Object.hasOwn(local,key)?local[key]:global[key]
  const kept:Settings={}
  for (const [key,pattern] of Object.entries(options)) {
    const v=effective(key)
    if ((typeof v==='string' || typeof v==='number') && String(v).length<=64 && pattern.test(String(v))) kept[key]=String(v)
  }
  if(typeof effective('read_iolog')==='string')kept.trace_replay='yes'
  return kept
}
function binsOf(raw:unknown, ios:N, samples:N):Histogram|null {
  if (ios===null || !ios || samples!==ios) return null
  const items=Object.entries(obj(raw))
  if (!items.length || items.length>4096) return null
  const bins=new Map<number,number>(); let total=0
  for(const [duration,count] of items) {
    const ns=integer(Number(duration)),n=integer(count)
    if (!/^\d+$/.test(duration) || ns===null || n===null || bins.has(ns)) return null
    bins.set(ns,n); total+=n
  }
  return total===ios ? bins : null
}
function fromBins(bins:Histogram, pct:number):N {
  const sorted=[...bins].sort(([a],[b])=>a-b)
  const total=sorted.reduce((n,[,count])=>n+count,0)
  if (!Number.isSafeInteger(total) || total===0) return null
  const rank=Math.ceil(total*(pct/100));let count=0
  for (const [ns,n] of sorted) {count+=n;if(count>=rank)return ns/1000}
  return null
}
function direction(raw:unknown):Measured {
  const d=obj(raw),ios=integer(d.total_ios)
  const unit=[['clat_ns',.001],['clat_us',1],['clat_ms',1000]] as const
  const found=unit.find(([key])=>Object.keys(obj(d[key])).length>0)
  const clat=obj(found && d[found[0]])
  // Accept histogram keys only from clat_ns, the documented nanosecond JSON+ format.
  const bins=found?.[0]==='clat_ns' ? binsOf(clat.bins,ios,integer(clat.N)) : null
  const pct=(p:number):N=>{
    if(!found || ios===0 || clat.N===0)return null
    const reported=Object.entries(obj(clat.percentile)).find(([k])=>/^\d+(?:\.\d+)?$/.test(k) && Number(k)===p)
    return scale(value(reported?.[1]),found[1]) ?? (bins ? fromBins(bins,p) : null)
  }
  return {ios,iops:value(d.iops),bytesPerSecond:value(d.bw_bytes) ?? scale(value(d.bw),1024),
    runtimeMs:value(d.runtime),p95Us:pct(95),p99Us:pct(99),bins}
}
export function parseFio(text:string):FioReport {
  if(text.length>MAX_FIO_BYTES)throw Error('单份报告不能超过 8 MiB')
  let parsed:unknown
  try{parsed=JSON.parse(text.replace(/^\uFEFF/,''))}catch{throw Error('不是有效的单份 JSON；请选择 fio 最终报告。')}
  const raw=obj(parsed)
  if(!Array.isArray(raw.jobs) || !raw.jobs.length || raw.jobs.length>128)throw Error('需要包含 1 至 128 条 jobs 记录的 fio 本地报告。')
  const ver=raw['fio version']
  if(typeof ver!=='string' || !/^fio-\d+(?:\.\d+){0,3}(?:[-+][\da-z.-]{1,32})?$/i.test(ver)) throw Error('无法识别报告的 fio 版本。')
  const global=obj(raw['global options'])
  const jobs=raw.jobs.map((entry)=>{
    const job=obj(entry)
    if(job.error!==undefined && job.error!==0)throw Error('报告含失败的 job，不能作为完整实验比较。')
    const read=direction(job.read),write=direction(job.write)
    if(![read,write].some(d=>d.iops!==null || d.bytesPerSecond!==null || d.ios!==null))
      throw Error('没有分方向的读写数据；不支持仅含 mixed 或 trim 的报告。')
    return {read,write,settings:safeSettings(global,obj(job['job options'])),trim:(value(obj(job.trim).total_ios) ?? 0)>0}
  })
  return {version:ver,jobs}
}
export async function readFioFile(file:File) {
  if(file.size>MAX_FIO_BYTES)throw Error('单份报告不能超过 8 MiB')
  return parseFio(await file.text())
}
function summarizeDirection(jobs:FioJob[],kind:Direction):Metrics {
  const all=jobs.map(j=>j[kind])
  if(all.length===1){
    const {ios,iops,bytesPerSecond,runtimeMs,p95Us,p99Us}=all[0]
    return {ios,iops,bytesPerSecond,runtimeMs,p95Us,p99Us}
  }
  const ios=all.every(x=>x.ios!==null) ? integer(all.reduce((n,x)=>n+(x.ios ?? 0),0)) : null
  const active=all.filter(x=>x.ios!==0)
  const combined=new Map<number,number>()
  if(active.length && active.every(x=>x.bins))for(const x of active)for(const [ns,n] of x.bins!)combined.set(ns,(combined.get(ns) ?? 0)+n)
  // Job runtime does not establish an overlapping measurement window: never sum job rates here.
  return {ios,iops:null,bytesPerSecond:null,runtimeMs:null,p95Us:fromBins(combined,95),p99Us:fromBins(combined,99)}
}
export function summarizeFio(report:FioReport,selection?:number):Summary {
  if(selection!==undefined && !report.jobs[selection])throw Error('请选择有效的 job 记录')
  const jobs=selection===undefined ? report.jobs : [report.jobs[selection]]
  const read=summarizeDirection(jobs,'read'),write=summarizeDirection(jobs,'write')
  const count=read.ios===null || write.ios===null ? null : integer(read.ios+write.ios)
  const keys=uniq(jobs.flatMap(j=>Object.keys(j.settings)));const settings:Settings={}
  for(const key of keys){const vals=uniq(jobs.map(j=>j.settings[key] ?? '未报告'));settings[key]=vals.length===1?vals[0]:'不同 job 设置不一致'}
  const notes:string[]=[]
  if(jobs.length>1)notes.push('多条记录不假定并发：整体速率和运行时长不相加。可选择单条记录查看。整体延迟仅合并样本数核对一致的 JSON+ clat_ns 直方图，取桶中点。')
  if(jobs.some(x=>x.trim))notes.push('含 trim；本卡仅比较读写，不计 trim。')
  if(jobs.some(x=>x.settings.group_reporting==='1')) notes.push('fio 组报告可能将多个 job 合并为一条记录，部分参数仅代表首个 job。')
  return {version:report.version,records:report.jobs.length,selection:selection===undefined?null:selection+1,read,write,
    readPercent:count ? read.ios!/count*100 : null,settings,jobSettings:jobs.map(j=>j.settings),notes}
}
export function metricChange(a:N,b:N,percentagePoints=false):N {
  if(a===null || b===null || (!percentagePoints && !a))return null
  const change=percentagePoints ? b-a : (b-a)/a*100
  return Number.isFinite(change)?change:null
}
export function compareFio(a:Summary,b:Summary) {
  const relative=(d:Direction)=>({iops:metricChange(a[d].iops,b[d].iops),bytesPerSecond:metricChange(a[d].bytesPerSecond,b[d].bytesPerSecond),
    p95Us:metricChange(a[d].p95Us,b[d].p95Us),p99Us:metricChange(a[d].p99Us,b[d].p99Us),ios:metricChange(a[d].ios,b[d].ios),
    runtimeMs:metricChange(a[d].runtimeMs,b[d].runtimeMs)})
  const readSharePoints=metricChange(a.readPercent,b.readPercent,true)
  const changes={unit:'% change vs A except share fields (percentage points)',read:relative('read'),write:relative('write'),
    readSharePoints,writeSharePoints:readSharePoints===null?null:-readSharePoints}
  const warnings:string[]=[]
  if(a.version!==b.version)warnings.push('fio 版本不同。')
  if(a.records!==b.records || a.jobSettings.length!==b.jobSettings.length)warnings.push('报告记录数或所选范围不同。')
  const diff=uniq([...Object.keys(a.settings),...Object.keys(b.settings)]).filter(key=>a.settings[key]!==b.settings[key] || a.settings[key]==='不同 job 设置不一致')
  if(diff.length)warnings.push('实验参数不同或未同时报告：'+diff.join('、')+'。')
  const incomplete=[a,b].some(s=>['rw','iodepth','ioengine'].some(k=>!s.settings[k]) ||
    !(s.settings.bs || s.settings.bssplit || s.settings.blocksize || s.settings.bsrange || s.settings.blocksize_range) ||
    !(s.settings.direct || s.settings.buffered))
  if(a.settings.trace_replay || b.settings.trace_replay)warnings.push('包含轨迹回放；卡片不含轨迹路径，需另行核对是否同一份输入。')
  if(incomplete)
    warnings.push('关键参数未全部报告，不能确认工作负载相同。')
  const changedDuration=(['read','write'] as const).some(k=>a[k].runtimeMs!==null && b[k].runtimeMs!==null && a[k].ios && b[k].ios &&
    Math.abs(a[k].runtimeMs!-b[k].runtimeMs!)>Math.max(10,Math.max(a[k].runtimeMs!,b[k].runtimeMs!)*.05))
  if(changedDuration)warnings.push('实测读写时长相差超过 5% 且超过 10 ms。')
  if([a,b].some(s=>[s.read,s.write].some(d=>d.ios!==null && d.ios>0 && d.ios<100)))warnings.push('至少一个方向不足 100 次 I/O，p99 易受单个样本影响。')
  return {schema:'redesk.fio-comparison.v1',units:{bytesPerSecond:'B/s',runtimeMs:'ms',p95Us:'µs',p99Us:'µs',readPercent:'% of read + write I/Os'},
    a,b,changes,warnings:[...warnings,...uniq([...a.notes,...b.notes])]}
}
