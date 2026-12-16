import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import { formatBytes } from '../lib/format'
import type { VaultPreview } from '../lib/contracts'

export function FileRisk({risk}: {risk:string}) {
  if (risk==='high') return <StatusBadge tone="danger">高风险</StatusBadge>
  if (risk==='medium') return <StatusBadge tone="warning">需核对</StatusBadge>
  if (risk==='low') return <StatusBadge tone="success">低风险</StatusBadge>
  return <StatusBadge>未分类</StatusBadge>
}

export function VaultPreviewDetails({preview}: {preview:VaultPreview}) {
  return <>
    <p>移入应用回收站 · {preview.files.length} 项 · {formatBytes(preview.files.reduce((total,file)=>total+file.bytes,0))}</p>
    <p className="warning">同分区回收不会立即释放空间。永久删除需另行确认。</p>
    <ul className="confirm-list insight-confirm" aria-label="回收清单" tabIndex={0}>
      {preview.files.map(file=><li key={file.path}><PathCopy path={file.path}/> · {formatBytes(file.bytes)}</li>)}
    </ul>
    {!!preview.notes?.length && <ul className="confirm-list" aria-label="清理风险" tabIndex={0}>
      {preview.notes.map((note,index)=><li key={index}><FileRisk risk={note.risk}/> {note.name} · {note.reason}</li>)}
    </ul>}
  </>
}
