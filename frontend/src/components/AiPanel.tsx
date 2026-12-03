import { lazy, Suspense, useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { ErrorNotice, Panel, useDesktop, useOperation } from './ui'
import { desktop } from '../lib/tauri'
import { formatAiReply } from '../lib/format'
import type { FileAi } from '../lib/contracts'

const RequestEditor = lazy(()=>import('./RequestEditor'))

export function AiPanel({file}: {file?:FileAi}) {
  const {boot,state:{ai}} = useDesktop()
  const {run,busy,error} = useOperation()
  const [viewRequest,setViewRequest] = useState(false)
  const request = ai.request
  const sent = useQuery({queryKey:['ai-request',request],enabled:viewRequest && !!request && !!ai.target,
    queryFn:()=>desktop('ai_request',{request:request!}),gcTime:0})
  return <Panel title="DeepSeek">
    <p className="muted">{file ? '仅发送扫描元数据和风险依据。最多提供 3 个路径示例，用户目录替换为 ~，文件内容不上传。' : '分析使用当前进程的数值摘要。'} 回答上限 180 字、3 行。</p>
    <div className="row">
      {!boot.has_key ? <Link to="/settings">配置 API Key</Link> : <>
        <button disabled={busy||ai.busy} onClick={()=>void run(async()=>{await desktop('ai',file ? {mode:'cleanup',file} : {mode:'analyze'})})}>{file?'解读清理项':'分析当前进程'}</button>
        {!file && <button disabled={busy||ai.busy} onClick={()=>void run(async()=>{await desktop('ai',{mode:'predict'})})}>趋势预测</button>}
        <button disabled={!ai.busy} onClick={()=>void run(async()=>{await desktop('ai_cancel')})}>停止请求</button>
      </>}
    </div>
    <ErrorNotice error={error||ai.error}/>
    {ai.busy && <p role="status">正在请求 DeepSeek…</p>}
    {ai.text && <pre aria-live="polite">{ai.target ? ai.target+'\n' : ''}{formatAiReply(ai.text)}</pre>}
    {!!request && ai.target && <details onToggle={(event)=>setViewRequest(event.currentTarget.open)}>
      <summary>查看发送给 AI 的信息</summary>
      <ErrorNotice error={sent.error}/>
      {viewRequest && sent.data && <Suspense fallback={<p>加载请求预览…</p>}><RequestEditor text={sent.data.messages.filter((message)=>message.role==='user').map((message)=>message.content).join('\n')}/></Suspense>}
    </details>}
  </Panel>
}
