import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { Link } from 'react-router'
import { Check, Copy, LoaderCircle, RefreshCw, Sparkles, Square, X } from 'lucide-react'
import { ErrorNotice, useDesktop, useOperation } from './ui'
import { AiRecommendations, fileChoices } from './AiRecommendations'
import { AiDisclosure, AiExplanation, AiFileOverview, AiIdentity, AiVerdict } from './AiReport'
import { AiResourceOverview } from './AiTrendChart'
import { copyText } from '../lib/clipboard'
import { fileInfo, localSample, processChoices, reportText, sameProcess, type AiSubject } from '../lib/aiReport'
import { desktop } from '../lib/tauri'
import type { AiRequest, Calls } from '../lib/contracts'
import './AiPanel.css'

export function AiRowButton({label, target, ...props}: ComponentProps<'button'> & {label:string; target:string}) {
  return <button {...props} type="button" className="ai-row-button" title={[label,props['aria-description']].filter(Boolean).join(' · ')}
    aria-label={label+' · '+target} aria-haspopup="dialog">
    <Sparkles size={15} aria-hidden="true"/>
  </button>
}

type ReportProps = {input?:AiRequest; subject:AiSubject; close:()=>void}

export function AiDrawer(props:ReportProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(()=>{
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    return ()=>{
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true})
    }
  },[])
  return <dialog ref={dialog} className="dialog ai-drawer" aria-modal="true"
    aria-label={props.subject.kind==='file'?'AI 文件解读':'AI 资源诊断'}
    onCancel={event=>{if (event.target===event.currentTarget) {event.preventDefault();props.close()}}}>
    <AiPanel {...props}/>
  </dialog>
}

function ReportFooter({report,close}:{report:string;close:()=>void}) {
  const [status,setStatus] = useState<'idle'|'success'|'manual'>('idle')
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    if (status!=='success') return
    const timeout = setTimeout(()=>setStatus('idle'),2200)
    return ()=>clearTimeout(timeout)
  },[status])
  return <footer className="ai-footer">
    {status==='manual' && <label>请手动复制报告
      <textarea readOnly rows={3} value={report} onFocus={event=>event.currentTarget.select()}/>
    </label>}
    <span>AI 分析仅供参考</span>
    <button type="button" ref={trigger} disabled={!report} aria-live="polite"
      onClick={async()=>setStatus(await copyText(report,trigger.current)?'success':'manual')}>
      {status==='success'?<><Check size={15}/>已复制</>:<><Copy size={15}/>复制报告</>}
    </button>
    <button type="button" className="primary" onClick={close}>完成</button>
  </footer>
}

export function AiPanel({input,subject,close=()=>{}}:Partial<ReportProps>) {
  const {boot,state:{ai,control}} = useDesktop('ai','control')
  const {run,busy,error} = useOperation()
  const started = useRef(false)
  const [last,setLast] = useState<AiRequest>()
  const [initial,setInitial] = useState<Calls['ai'][1]>()
  function start(request:AiRequest) {
    void run(async()=>{
      setInitial(undefined)
      setLast(request)
      setInitial(await desktop('ai',request))
    })
  }
  useEffect(()=>{
    // The row action is the user's explicit request. The details view starts locally.
    if (!input || !boot.has_key || started.current) return
    started.current = true
    start(input)
  })
  const id = initial?.request
  const replaced = id!==undefined && (ai.request??0)>id
  const result = replaced ? undefined : id!==undefined && ai.request===id ? ai : initial
  const pending = !!result?.busy || (busy&&!id)
  const failure = error || result?.error || (replaced?'此请求已被新的分析替换，请重试。':'')
  const answer = !pending&&!failure && result?.text ? result : undefined
  const diagnosis = answer?.diagnosis
  const mode = last?.mode??input?.mode??'analyze'
  const snapshot = initial?.snapshot
  const proc = subject?.kind==='process'?subject:undefined
  const file = subject?.kind==='file' ? fileInfo(subject.item,snapshot && 'kind' in snapshot?snapshot:undefined,boot.home) : undefined
  const sample = snapshot && 'trends' in snapshot ? snapshot : proc ? localSample(proc) : undefined
  const managed = control?.managed.find(item=>item.active && sameProcess(proc?.key,item.key))
  const guard = control?.pressure_guard
  const protectedNow = sameProcess(proc?.key,guard?.active?.key) ? guard?.active : undefined
  const guardTimes = guard?.events.filter(item=>item.action==='apply'&&item.mode!=='shadow'&&sameProcess(proc?.key,item.key)).map(item=>item.timestamp)
  const choices = file ? (answer && input?.mode==='cleanup' && 'id' in input.file && file.complete ? fileChoices : [])
    : proc && answer ? processChoices(proc,diagnosis,answer.actions??[],control,boot.platform==='Linux',sample) : []
  const report = answer ? reportText(file?.name??proc?.name??'',proc?.key,sample,file,diagnosis,answer.text!,choices) : ''
  const disabled = busy || pending || !boot.has_key
  return <>
    <header className="ai-header">
      <h2><Sparkles size={20} aria-hidden="true"/>{file?'AI 文件解读':'AI 资源诊断'}</h2>
      <span title={boot.model}>DeepSeek</span>
      <button type="button" title="重新分析" aria-label="重新分析" disabled={disabled||!last} onClick={()=>last&&start(last)}>
        <RefreshCw size={17} aria-hidden="true"/>
      </button>
      <button type="button" title="关闭" aria-label="关闭" onClick={close}><X size={20} aria-hidden="true"/></button>
    </header>
    <div className="ai-body" key={'body:'+id} role="region" aria-label="诊断报告" tabIndex={0}>
      {subject && <AiIdentity subject={subject} sample={sample} file={file}/>}
      {!boot.has_key ? <div className="ai-notice">
        <p role="alert">未配置 DeepSeek API Key，尚未发送请求。</p>
        <Link to="/settings">前往设置配置 DeepSeek API Key</Link>
      </div> : pending ? <div className="ai-notice ai-wait">
        <LoaderCircle size={19} aria-hidden="true"/>
        <span role="status">{id?'正在请求 DeepSeek…':'正在读取本地快照…'}</span>
        {id && <button type="button" onClick={()=>void run(async()=>{
          const cancelled = await desktop('ai_cancel',{request:id})
          if (cancelled.request===id) setInitial({...cancelled,snapshot})
        })} disabled={busy}><Square size={12}/>停止请求</button>}
      </div> : failure ? <div className="ai-notice">
        <ErrorNotice error={failure}/>
        {last && <button type="button" disabled={busy} onClick={()=>start(last)}>重试</button>}
      </div> : answer && <AiVerdict diagnosis={diagnosis} file={file} text={answer.text}/>}
      {!input && proc && boot.has_key && <div className="ai-modes">
        {!last && <p>仅向 DeepSeek 发送当前进程的数值摘要和身份信息，不含命令行。</p>}
        <button type="button" disabled={disabled} aria-pressed={last?.mode==='analyze'} onClick={()=>start({mode:'analyze',key:proc.key})}>分析当前进程</button>
        <button type="button" disabled={disabled} aria-pressed={last?.mode==='predict'} onClick={()=>start({mode:'predict',key:proc.key})}>趋势预测</button>
      </div>}
      {file && <AiFileOverview file={file}/>}
      {sample && <AiResourceOverview sample={sample} memoryHigh={protectedNow?.high_bytes??managed?.limits?.memory_high}
        memoryMax={managed?.limits?.memory_max} guardTimes={guardTimes}/>}
      {diagnosis && <AiExplanation diagnosis={diagnosis} file={!!file}/>}
      {subject && choices.length>0 && <AiRecommendations subject={subject} choices={choices}
        file={input?.mode==='cleanup'?input.file:undefined} close={close}/>}
      <AiDisclosure request={result?.request} mode={mode}/>
    </div>
    <ReportFooter key={id} report={report} close={close}/>
  </>
}
