import { useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, ArrowUpRight, ChartNoAxesCombined, CircleAlert, CircleCheck, Cpu, FileText, Files, Info, ShieldCheck, TriangleAlert } from 'lucide-react'
import { AdvancedOptions } from './AdvancedOptions'
import { ErrorNotice } from './ui'
import type { AiDiagnosis, AiRequest, AiSample } from '../lib/contracts'
import { confidence, duration, statuses, trends, type AiSubject, type FileInfo } from '../lib/aiReport'
import { formatAiReply, formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'

const symbols = {stable:CircleCheck,observe:Info,risk:TriangleAlert,high_risk:CircleAlert,insufficient:Info}

export function AiIdentity({subject,sample,file}:{subject:AiSubject;sample?:AiSample;file?:FileInfo}) {
  const process = subject.kind==='process' ? subject : undefined
  const id = process?.key
  const icons = useQuery({queryKey:['process-icons',id?[id]:[]],enabled:!!id&&!process?.icon,
    queryFn:()=>desktop('process_icons',{keys:[id!]}),staleTime:Infinity,retry:false,
    refetchInterval:query=>query.state.data?.pending&&!query.state.error?750:false})
  const icon = process?.icon || Object.entries(icons.data?.icons??{}).find(([key])=>key.split(':').map(Number).join(':')===id?.join(':'))?.[1]
  const Icon = process ? Cpu : subject.kind==='file' && 'path' in subject.item ? FileText : Files
  return <div className="ai-identity">
    <span aria-hidden="true">{icon?.startsWith('data:image/')?<img src={icon} alt=""/>:<Icon size={23}/>}</span>
    <div>
      <h3><bdi>{process?.name??file?.name}</bdi></h3>
      {id ? <p>PID {id[0]}{sample && <> · {sample.sample_count>1?'已采样 '+duration(sample.window_seconds):'单次快照'} · {sample.sample_count} 个样本</>}</p>
        : <p className="ai-path"><bdi>{file?.subline}</bdi></p>}
    </div>
  </div>
}

export function AiVerdict({diagnosis,file,text}:{diagnosis?:AiDiagnosis;file?:FileInfo;text?:string}) {
  const [expanded,setExpanded] = useState(false)
  const status = file?.risk==='high'?'high_risk':file?.risk==='medium'?'risk':diagnosis?.status??'insufficient'
  const Icon = symbols[status]
  const title = file ? (file.label==='AI 模型资产'?file.label:diagnosis?.label || file.label) : diagnosis ? statuses[status] : '文本解读'
  const body = diagnosis?.summary || text || ''
  const preview = diagnosis ? body : formatAiReply(body)
  return <section className="ai-verdict" data-status={status} aria-live="polite">
    <Icon size={20} aria-hidden="true"/>
    <div><h3>{title}</h3>
      <p>{expanded ? body : preview}</p>
      {preview!==body && <button type="button" className="ai-expand" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
        {expanded?'收起详细分析':'展开详细分析'}</button>}
    </div>
  </section>
}

export function AiFileOverview({file}:{file:FileInfo}) {
  return <section className="ai-file" aria-label="文件概览">
    <dl>
      <div><dt>逻辑大小</dt><dd>{formatBytes(file.bytes)}</dd></div>
      <div><dt>文件类型</dt><dd>{file.type}</dd></div>
      <div><dt>清理风险</dt><dd data-risk={file.risk}>{file.riskLabel}</dd></div>
    </dl>
    {file.risk==='high' && <p className="ai-locked"><ShieldCheck size={15} aria-hidden="true"/>本地规则：仅查看，不能回收。</p>}
    {file.reason && <p>{file.reason}</p>}
    {file.complete===false && <p>扫描不完整，请重新扫描后再操作。</p>}
    {file.keepOne && <p>重复文件至少保留一份。</p>}
    <p>同分区移入回收站通常不会立即释放空间。逻辑大小不等于可释放量。</p>
  </section>
}

export function AiExplanation({diagnosis,file}:{diagnosis:AiDiagnosis;file:boolean}) {
  const [expanded,setExpanded] = useState(false)
  const {behavior,findings,prediction} = diagnosis
  const visible = file ? 2 : 3
  const section = useRef<HTMLElement>(null)
  const [clipped,setClipped] = useState(false)
  useLayoutEffect(()=>{
    if (expanded || findings.length>visible) return
    const container = section.current!
    const measure = ()=>setClipped([...container.querySelectorAll('p,li>span')].some(el=>el.scrollHeight>el.clientHeight+1))
    measure()
    if (typeof ResizeObserver==='undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return ()=>observer.disconnect()
  },[diagnosis,expanded,findings.length,visible])
  const expandable = findings.length>visible || clipped || expanded
  return <section ref={section} className="ai-analysis" aria-label="详细分析" data-collapsed={!expanded}>
    <div><h3>{file?<FileText size={16}/>:<Activity size={16}/>}{file?'文件用途':'进程行为'}</h3><p>{behavior}</p></div>
    {findings.length>0 && <div>
      <h3><ChartNoAxesCombined size={16}/>{file?'删除影响':'当前占用与近期变化'}</h3>
      <ul>{(expanded?findings:findings.slice(0,visible)).map((line,i)=><li key={i}><span>{line}</span></li>)}</ul>
    </div>}
    {!file && prediction && <div>
      <h3><ArrowUpRight size={16}/>未来 5 分钟趋势
        <span>{trends[prediction.trend]} · 置信度{confidence[prediction.confidence]}</span>
      </h3>
      <p>{prediction.description}</p>
    </div>}
    {expandable && <button type="button" className="ai-expand" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
      {expanded?'收起详细分析':'展开详细分析'}
    </button>}
  </section>
}

export function AiDisclosure({mode,request}:{mode:AiRequest['mode'];request?:number}) {
  const [show,setShow] = useState(false)
  const sent = useQuery({queryKey:['ai-request',request],enabled:show && !!request,
    queryFn:()=>desktop('ai_request',{request:request!}),retry:false,gcTime:0,staleTime:Infinity})
  const file = mode==='cleanup'
  return <section className="ai-disclosure">
    <p><ShieldCheck aria-hidden="true" size={16}/>{file?'仅发送扫描元数据，不读取文件内容。':
      mode==='process'?'命令行只含程序名和选项名，隐藏参数值。':'仅分析当前进程的采样摘要，不发送命令行。'}</p>
    <AdvancedOptions title={request?'查看发送给 AI 的'+(file?'文件元数据':'数据'):'查看发送范围'} onToggle={setShow}>
      <p>{file?'平台、名称、分类、风险依据、扫描状态、数量与大小；最多 3 个路径样本（含大小和修改时间），主目录替换为 ~，每条路径最多 1024 字符。':
        '平台、PID、名称、采样时长、资源指标、各项趋势最多 30 点、最多 10 条线程编号与 CPU、打开文件和采样错误计数。'}
        {mode==='process' && '另含近期 RSS、程序与选项名、cgroup 路径、系统压力、Swap、ZRAM 和护栏状态。'}</p>
      <ErrorNotice error={sent.error}/>
      {show && request && (sent.data ?
        <textarea className="ai-request-preview" aria-label="发送给 AI 的数据（只读）"
          readOnly rows={10} wrap="soft" spellCheck={false}
          value={sent.data.messages.filter(message=>message.role==='user').map(message=>message.content).join('\n')}/>
        : sent.isPending && <p role="status">读取中…</p>)}
    </AdvancedOptions>
  </section>
}
