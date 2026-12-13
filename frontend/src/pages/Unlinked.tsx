import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { ErrorNotice } from '../components/ui'
import { desktop } from '../lib/tauri'
import { formatBytes } from '../lib/format'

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
  return <>
    <div className="row diag-actions">
      <h1>已删除仍占用</h1>
      <button type="button" className="primary row" disabled={isFetching} onClick={()=>{
        setLimit(20)
        void refetch()
      }}><RefreshCw size={16} aria-hidden/>{isFetching?'正在检查…':data?'重新检查':'检查占用'}</button>
    </div>
    {!data && <p className="muted">查找已经删除、但仍被进程打开的文件。只读检查，不结束进程。</p>}
    <ErrorNotice error={error}/>
    {data && <section className="panel stack" aria-label="占用快照">
      <dl className="diag-stats" role="status">
        <div><dt>估算占用</dt><dd><strong>{formatBytes(data.allocated)}</strong></dd></div>
        <div><dt>可见文件</dt><dd>{data.files.length} 个</dd></div>
        <div><dt>完整检查</dt><dd>{data.scanned} 个进程</dd></div>
      </dl>
      {(data.skipped>0 || data.limited) && <p className="warning">覆盖不全
        {data.skipped>0 && ' · '+data.skipped+' 个进程未完整读取'}
        {data.limited && ' · 达到检查上限'}</p>}
      {!!data.files.length && <div className="row">
        <input type="search" aria-label="筛选占用" placeholder="文件路径、进程名或 PID" value={filter}
          onChange={event=>{setFilter(event.target.value);setLimit(20)}}/>
        <span className="muted">{files.length} 项</span>
      </div>}
      {!files.length && <p>{data.files.length?'没有匹配项':'可见范围内未发现已删除仍打开的文件。'}</p>}
      {files.slice(0,limit).map(file=><details className="panel diag-file" key={file.id}>
        <summary className="diag-path">
          <strong>{formatBytes(file.allocated)}</strong> · {file.path} · {file.holders.length} 个进程
        </summary>
        <p className="muted">逻辑大小 {formatBytes(file.logical)} · 设备号:inode {file.id}</p>
        <ul>{file.holders.map(owner=>{
          const label = owner.name+' · PID '+owner.pid
          return <li key={owner.pid} className="row">
            {owner.created==null ? label :
              <Link className="diag-link" to={'/memory?pid='+owner.pid+'&created='+owner.created}>{label}</Link>}
            <span className="muted">{owner.fds} 个描述符</span>
          </li>
        })}</ul>
      </details>)}
      {files.length>limit && <button type="button" onClick={()=>setLimit(limit+20)}>显示更多</button>}
      <details>
        <summary>为什么不是实际可释放空间？</summary>
        <p className="muted">按设备号和 inode 去重，统计已分配块。可能含无名临时文件，不含仅由内存映射持有的文件。共享块、快照等会影响实际释放量。</p>
      </details>
    </section>}
  </>
}
