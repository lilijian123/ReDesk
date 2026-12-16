import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { ArrowDownToLine, ChevronRight, Eye, FolderOpen, ListMinus, SlidersHorizontal, SquareStack } from 'lucide-react'
import type { AiSubject, Choice } from '../lib/aiReport'
import type { FileAi } from '../lib/contracts'
import { desktop } from '../lib/tauri'
import { Confirm, ErrorNotice, useOperation } from './ui'

const icons = {observe:Eye,set_limit:SlidersHorizontal,save_rule:SquareStack,low_priority:ArrowDownToLine,reveal:FolderOpen,exclude:ListMinus}

export const fileChoices:Choice[] = [
  {action:'reveal',label:'打开所在目录',detail:'在文件管理器中核对位置和相邻文件。'},
  {action:'exclude',label:'加入扫描排除列表',detail:'下次扫描不再显示此文件路径，不改动文件。'},
]

export function AiRecommendations({choices,subject,file,close}:{
  choices:Choice[]; subject:AiSubject; file?:FileAi; close:()=>void
}) {
  const navigate = useNavigate()
  const client = useQueryClient()
  const [pending,setPending] = useState<'reveal'|'exclude'>()
  const [status,setStatus] = useState('')
  const {run,busy,error,clearError} = useOperation()
  const localPath = subject.kind==='file' && 'path' in subject.item ? subject.item.path : ''
  const excluded = client.getQueryData<string[]>(['file-exclusions'])?.includes(localPath)
  function choose({action,draft}:Choice) {
    if (subject.kind==='process') {
      const [pid,created] = subject.key
      close()
      // The memory page checks this exact process and confirms any switch away from an active trace.
      navigate('/memory?pid='+pid+'&created='+created,{state:draft?{recommendation:draft}:null})
    } else if (action==='reveal'||action==='exclude') {
      clearError()
      setStatus('')
      setPending(action)
    }
  }
  function confirm() {
    void run(async()=>{
      if (!pending || !localPath || !file || !('id' in file) || !file.generation || file.tool!==file.workspace) {
        throw new Error('文件记录已失效，请重新扫描。')
      }
      const target = {workspace:file.workspace,tool:file.workspace,scope:file.scope,id:file.id,generation:file.generation,confirmed:true as const}
      if (pending==='reveal') {
        await desktop('file_reveal',target)
        setStatus('已请求打开所在目录。')
      } else {
        client.setQueryData(['file-exclusions'],await desktop('file_exclude',target))
        setStatus('已排除，下次扫描生效。可在扫描页的排除列表中撤销。')
      }
      setPending(undefined)
    })
  }
  const reveal = pending==='reveal'
  return <section className="ai-choices" aria-label="推荐操作">
    <h3>推荐操作</h3>
    <div className="ai-choice-list">
      {choices.map(choice=>{
        const Icon = icons[choice.action]
        const disabled = choice.action==='exclude' && excluded
        return <button type="button" key={choice.action} onClick={()=>choose(choice)} disabled={busy||disabled}
          aria-haspopup={choice.action!=='observe'?'dialog':undefined}>
          <Icon size={19} aria-hidden="true"/>
          <span><strong>{disabled?'已加入扫描排除列表':choice.label}{choice.primary&&<small>推荐</small>}</strong>
            <span>{choice.detail}</span></span>
          <ChevronRight size={17} aria-hidden="true"/>
        </button>
      })}
    </div>
    {status && <p role="status">{status}</p>}
    {pending && <Confirm title={reveal?'打开所在目录':'排除此文件路径'} confirm={reveal?'确认打开':'确认排除'} required={false}
      busy={busy} close={()=>setPending(undefined)} onConfirm={confirm}>
      <p><bdi>{localPath}</bdi></p>
      <p>{reveal?'只打开上级目录，不打开文件。':'从下次分类、大文件和重复文件扫描结果中排除此文件路径。不会修改文件，也不会影响空间矩阵。'}</p>
      <ErrorNotice error={error}/>
    </Confirm>}
  </section>
}
