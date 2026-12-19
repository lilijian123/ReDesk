import { memo, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { compareFio, metricChange, readFioFile, summarizeFio, type FioReport } from '../lib/fioComparison'
import './FioComparison.css'

type Source = {report?:FioReport;selection?:number;message?:string;error?:boolean}
type Slot = 'a'|'b'
type N = number|null
const fmt=(v:N):string=>v===null?'—':v.toLocaleString('zh-CN',{maximumFractionDigits:3,maximumSignificantDigits:8})
function delta(a:N,b:N,points=false) {
  const d=metricChange(a,b,points)
  if(d===null)return '—'
  return (d>0?'+':'')+fmt(d)+(points?' 个百分点':'%')
}
function Input({slot,source,locked,onFile,onSelect}:{slot:Slot;source:Source;locked:boolean;onFile:(f:File)=>void;onSelect:(s?:number)=>void}) {
  const label=slot==='a'?'A · 基线':'B · 对照'
  return <div className="fio-source">
    <label>{label}<input type="file" accept=".json,.json+,application/json" disabled={locked} aria-label={label+'报告'}
      onChange={e=>{const f=e.target.files?.[0];if(f){e.target.value='';onFile(f)}}}/></label>
    {source.message && <small role={source.error?'alert':'status'}>{source.message}</small>}
    {source.report && <div className="row"><small>{source.report.version} · {source.report.jobs.length} 条记录</small>
      {source.report.jobs.length>1 && <select aria-label={label+'统计范围'} value={source.selection ?? ''} disabled={locked}
        onChange={e=>onSelect(e.target.value===''?undefined:Number(e.target.value))}>
        <option value="">全部记录</option>{source.report.jobs.map((_,i)=><option value={i} key={i}>记录 {i+1}</option>)}</select>}
    </div>}
  </div>
}

export const FioComparison=memo(function FioComparison(){
  const [sources,setSources]=useState<Record<Slot,Source>>({a:{},b:{}})
  const epoch=useRef({a:0,b:0})
  const [saving,setSaving]=useState(false)
  const [saved,setSaved]=useState('')
  async function choose(slot:Slot,file:File) {
    const version=++epoch.current[slot]
    const replace=(source:Source)=>{if(version===epoch.current[slot])setSources(prev=>({...prev,[slot]:source}))}
    setSaved('');replace({message:'正在读取…'})
    try{const report=await readFioFile(file);replace({report,message:file.name})}
    catch(error){replace({error:true,message:error instanceof Error?error.message:'无法读取报告'})}
  }
  const card=useMemo(()=>{
    const {a,b}=sources
    return a.report && b.report ? compareFio(summarizeFio(a.report,a.selection),summarizeFio(b.report,b.selection)) : null
  },[sources])
  async function save(){
    if(!card || saving)return
    setSaving(true);setSaved('')
    try {
      const path=await invoke<string|null>('export_fio_comparison',{contents:JSON.stringify(card,null,2)})
      setSaved(path?'已保存：'+path:'已取消，未写入文件。')
    } catch(error){setSaved(typeof error==='string'?error:error instanceof Error?error.message:'保存失败')}
    finally{setSaving(false)}
  }
  const rows:[string,N,N,boolean?][]=[]
  if(card){
    for(const [dir,zh] of [['read','读'],['write','写']] as const) {
      const a=card.a[dir],b=card.b[dir]
      rows.push([zh+' IOPS',a.iops,b.iops],[zh+'吞吐（MiB/s）',a.bytesPerSecond===null?null:a.bytesPerSecond/2**20,b.bytesPerSecond===null?null:b.bytesPerSecond/2**20],
        [zh+'完成延迟 p95（µs）',a.p95Us,b.p95Us],[zh+'完成延迟 p99（µs）',a.p99Us,b.p99Us],
        [zh+'请求数',a.ios,b.ios],[zh+'运行时长（ms）',a.runtimeMs,b.runtimeMs])
    }
    rows.push(['读占比（按请求数，%）',card.a.readPercent,card.b.readPercent,true],['写占比（按请求数，%）',
      card.a.readPercent===null?null:100-card.a.readPercent,card.b.readPercent===null?null:100-card.b.readPercent,true])
  }
  return <section className="panel fio-comparison" aria-label="fio 实验对比">
    <h2>fio 实验对比</h2><p className="muted">选择两份 fio JSON / JSON+ 最终报告。仅在本机读取，不会启动压测。</p>
    <div className="fio-sources">{(['a','b'] as const).map(slot=><Input key={slot} slot={slot} source={sources[slot]} locked={saving}
      onFile={f=>void choose(slot,f)} onSelect={selection=>{setSaved('');setSources(p=>({...p,[slot]:{...p[slot],selection}}))}}/>)}</div>
    {card && <>
      <div className="fio-table-wrap"><table><caption>读写指标</caption><thead><tr><th scope="col">指标</th><th scope="col">A</th><th scope="col">B</th><th scope="col">B 相对 A</th></tr></thead>
        <tbody>{rows.map(([label,a,b,points])=><tr key={label}><th scope="row">{label}</th><td>{fmt(a)}</td><td>{fmt(b)}</td><td>{delta(a,b,points)}</td></tr>)}</tbody></table></div>
      <small className="muted">— 表示无法计算或未报告。延迟只取完成延迟（clat），不以总延迟代替。</small>
      {card.warnings.length>0 && <ul className="fio-caveats">{card.warnings.map(w=><li key={w}>{w}</li>)}</ul>}
      <details><summary>实验参数</summary><div className="fio-sources">{([card.a,card.b]).map((s,i)=>
        <div key={i}><strong>{i?'B':'A'}</strong>{s.jobSettings.map((values,j)=><div key={j}>记录 {s.selection ?? j+1}：{Object.entries(values).map(([k,v])=>k+'='+v).join(' · ') || '未报告可归档参数'}</div>)}</div>
      )}</div></details>
      <div className="row"><button type="button" data-export="" disabled={saving} onClick={()=>void save()}>{saving?'正在保存…':'保存对比卡（JSON）'}</button>
        <small className="muted">不含文件路径、job 名称或原始报告。</small></div>
      {saved && <small role="status">{saved}</small>}
    </>}
  </section>
})
