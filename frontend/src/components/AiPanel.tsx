import { lazy, Suspense, useEffect, useRef, useState, type ComponentProps } from 'react'
import { Link, useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { ErrorNotice, Panel, useDesktop, useOperation } from './ui'
import { desktop } from '../lib/tauri'
import { formatAiReply } from '../lib/format'
import { Sparkles } from 'lucide-react'
import type { AiAction, AiRequest } from '../lib/contracts'

const RequestEditor = lazy(()=>import('./RequestEditor'))

export function AiRowButton({label, target, ...props}: ComponentProps<'button'> & {label:string; target:string}) {
  return <button {...props} type="button" className="ai-row-button" title={label} aria-label={label+' · '+target}>
    <Sparkles size={15} aria-hidden="true"/>
  </button>
}

export function AiDrawer({input, title, close}: {input:AiRequest; title:string; close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const element = dialog.current!
    element.showModal()
    return ()=>element.close()
  },[])
  return <dialog ref={dialog} className="dialog rule-drawer ai-drawer" aria-label={title}
    onCancel={(event)=>{event.preventDefault();close()}}>
    <div className="ai-drawer-heading"><h2>{title}</h2><button type="button" onClick={close}>关闭</button></div>
    <AiPanel input={input}/>
  </dialog>
}

export function AiPanel({input}: {input?:AiRequest}) {
  const {boot,state:{ai}} = useDesktop('ai')
  const {run,busy,error} = useOperation()
  const navigate = useNavigate()
  function open(action:AiAction) {
    void run(async()=>{
      if (action.kind==='cleanup') {
        const scanPath = await desktop('cleanup_directory_check',{path:action.path})
        navigate('/files',{state:{scanPath}})
      } else {
        // The process page verifies the target and confirms any active trace switch.
        navigate('/memory?pid='+action.key[0]+'&created='+action.key[1],{state:{recommendation:action}})
      }
    })
  }
  const [viewRequest,setViewRequest] = useState(false)
  const [requestId,setRequestId] = useState<number>()
  const started = useRef(false)
  function start(request:AiRequest) {
    void run(async()=>{
      setRequestId(undefined)
      setViewRequest(false)
      setRequestId((await desktop('ai',request)).request)
    })
  }
  useEffect(()=>{
    if (!input || !boot.has_key || started.current) return
    started.current = true
    start(input)
  })
  const result = (input ? ai.request===requestId && requestId!==undefined
    : ai.mode==='analyze'||ai.mode==='predict') ? ai : undefined
  const requestError = error || result?.error || (input && !busy && requestId!==undefined &&
    (ai.request??0)>requestId ? '此请求已被新的分析替换，请重试。' : '')
  const request = result?.request
  const sent = useQuery({queryKey:['ai-request',request],enabled:viewRequest && !!request && !!result?.target,
    queryFn:()=>desktop('ai_request',{request:request!}),gcTime:0})
  return <Panel title="DeepSeek">
    <p className="muted">{input?.mode==='cleanup' ? '发送扫描元数据和风险依据。用户目录替换为 ~，文件内容留在本机。'
      : input?.mode==='process' ? '发送进程资源样本、cgroup 与系统压力。命令行仅包含可执行文件名和选项名。'
      : '分析使用当前进程的数值摘要。'}</p>
    <div className="row">
      {!boot.has_key ? <><p role="alert" className="warning">未配置 DeepSeek API Key，尚未发送请求。</p>
        <Link to="/settings">前往设置配置 DeepSeek API Key</Link></> : <>
        {!input && <>
          <button disabled={busy||ai.busy} onClick={()=>void run(async()=>{await desktop('ai',{mode:'analyze'})})}>分析当前进程</button>
          <button disabled={busy||ai.busy} onClick={()=>void run(async()=>{await desktop('ai',{mode:'predict'})})}>趋势预测</button>
        </>}
        {result?.busy && <button onClick={()=>void run(async()=>{await desktop('ai_cancel')})}>停止请求</button>}
        {input && !busy && requestError && <button type="button" onClick={()=>start(input)}>重试</button>}
      </>}
    </div>
    <ErrorNotice error={boot.has_key && requestError}/>
    {(result?.busy || (input && busy && requestId===undefined)) && <p role="status">正在请求 DeepSeek…</p>}
    {result?.text && <pre aria-live="polite">{result.target ? result.target+'\n' : ''}{formatAiReply(result.text)}</pre>}
    <div className="row">
      {result?.actions?.map((action,index)=>
        <button key={index} disabled={busy} onClick={()=>open(action)}>
          {action.kind==='cleanup' ? '核对清理目录 · '+action.path :
            (action.kind==='limit' ? '核对限额' : action.kind==='low_priority' ? '核对低优先级设置' : '核对持久化规则')+' · PID '+action.key[0]}
        </button>)}
    </div>
    {!!request && result?.target && <details onToggle={(event)=>setViewRequest(event.currentTarget.open)}>
      <summary>查看发送给 AI 的信息</summary>
      <ErrorNotice error={sent.error}/>
      {viewRequest && sent.data && <Suspense fallback={<p>加载请求预览…</p>}><RequestEditor text={sent.data.messages.filter((message)=>message.role==='user').map((message)=>message.content).join('\n')}/></Suspense>}
    </details>}
  </Panel>
}
