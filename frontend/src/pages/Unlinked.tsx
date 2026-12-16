import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, RefreshCw } from 'lucide-react'
import { EmptyState } from '../components/EmptyState'
import { InfoTip } from '../components/InfoTip'
import { MetricCard } from '../components/MetricCard'
import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import { ErrorNotice } from '../components/ui'
import { desktop } from '../lib/tauri'
import { formatBytes } from '../lib/format'
import './cleanup-insights.css'

export function UnlinkedPage() {
  const [filter,setFilter] = useState('')
  const [limit,setLimit] = useState(20)
  const {data,error,refetch,isFetching} = useQuery({
    queryKey:['unlinked-files'], queryFn:()=>desktop('unlinked_files'),
    enabled:false, retry:false, gcTime:0,
  })
  const query = filter.trim().toLowerCase()
  const files = data?.files.filter(file=>!query || file.path.toLowerCase().includes(query) ||
    file.holders.some(owner=>owner.name.toLowerCase().includes(query)||String(owner.pid)===query)) ?? []
  return <div className="unlinked">
    <div className="row diag-actions">
      <h1>已删除仍占用</h1>
      <button type="button" className="primary row" disabled={isFetching} onClick={()=>{
        setLimit(20)
        void refetch()
      }}><RefreshCw size={16} aria-hidden/>{isFetching?'正在检查…':data?'重新检查':'检查占用'}</button>
    </div>
    <ErrorNotice error={error}/>
    {!data && !error && <EmptyState title={isFetching?'正在检查可见进程…':'查找仍被进程打开的已删除文件'}>
      只读检查，不读取文件内容，不结束进程。
    </EmptyState>}
    {data && <section className="stack" aria-label="占用快照" aria-busy={isFetching}>
      {error && <StatusBadge tone="warning">检查失败，显示上次快照</StatusBadge>}
      <div className="unlinked-metrics" role="status">
        <MetricCard label="估算占用" value={formatBytes(data.allocated)}
          help={<InfoTip label="估算占用说明">按设备号和 inode 去重，统计已分配块。共享块、快照等会影响实际释放量，逻辑大小不等于可释放空间。</InfoTip>}/>
        <MetricCard label="可见文件" value={data.files.length+' 个'}
          help={<InfoTip label="可见文件说明">只统计仍有可见文件描述符的无链接普通文件。可能含无名临时文件，不含仅由内存映射持有的文件。</InfoTip>}/>
        <MetricCard label="完整检查" value={data.scanned+' 个进程'}
          help={<InfoTip label="检查范围说明">只检查可读取的 /proc 进程目录。进程退出、权限受限或达到检查上限时，结果可能不完整。</InfoTip>}/>
      </div>
      {(data.skipped>0 || data.limited) && <div className="row" role="status">
        <StatusBadge tone="warning">覆盖不全</StatusBadge>
        {data.skipped>0 && <span>{data.skipped} 个进程未完整读取</span>}
        {data.limited && <span>达到检查上限</span>}
      </div>}
      {!!data.files.length && <div className="row">
        <input type="search" aria-label="筛选占用" placeholder="路径、进程名或 PID" value={filter}
          onChange={event=>{setFilter(event.target.value);setLimit(20)}}/>
        <span className="muted">{files.length} 项</span>
      </div>}
      {!files.length && <EmptyState title={data.files.length?'没有匹配项':'可见范围内未发现已删除仍打开的文件。'}>
        {!!data.files.length && <button type="button" onClick={()=>{setFilter('');setLimit(20)}}>清除筛选</button>}
      </EmptyState>}
      {files.slice(0,limit).map(file=><details className="unlinked-file" key={file.id}>
        <summary>
          <ChevronRight className="insight-chevron" size={16} aria-hidden/>
          <strong>{formatBytes(file.allocated)}</strong>
          <span className="truncate" title={file.path}>{file.path}</span>
          <span className="muted">{file.holders.length} 个进程</span>
          {data.allocated>0 && <span className="insight-track" aria-hidden>
            <span style={{width:(100*file.allocated/data.allocated)+'%'}}/>
          </span>}
        </summary>
        <div className="stack">
          <PathCopy path={file.path}/>
          <p className="muted">逻辑大小 {formatBytes(file.logical)} · 设备号:inode {file.id}</p>
          <ul>{file.holders.map(owner=>{
            const label = owner.name+' · PID '+owner.pid
            return <li key={owner.pid} className="row">
              {owner.created==null ? label :
                <Link className="diag-link" to={'/memory?pid='+owner.pid+'&created='+owner.created}>{label}</Link>}
              <span className="muted">{owner.fds} 个描述符</span>
            </li>
          })}</ul>
        </div>
      </details>)}
      {files.length>limit && <button type="button" onClick={()=>setLimit(limit+20)}>显示更多</button>}
    </section>}
  </div>
}
