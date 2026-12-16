import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Confirm, ErrorNotice, useOperation } from '../components/ui'
import { PathCopy } from '../components/PathCopy'
import type { LongTraceSession } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop, exportFio, pickFolder } from '../lib/tauri'

export function FioExport({session}: {session:LongTraceSession}) {
  const [open,setOpen] = useState(false)
  const [device,setDevice] = useState(session.devices[0]??'')
  const [directory,setDirectory] = useState('')
  const [saved,setSaved] = useState('')
  const [cancelled,setCancelled] = useState(false)
  const {run,busy,error} = useOperation()
  const profile = useQuery({queryKey:['long-trace-fio',session.id,device],enabled:open&&!!device,
    queryFn:()=>desktop('long_trace_fio_profile',{id:session.id,device})})
  const data = profile.data

  return <div className="capture-export">
    <button disabled={session.status!=='stopped'||!!session.dropped||!session.bytes_written||!session.devices.length}
      onClick={()=>{setCancelled(false);setOpen(true)}}>导出 fio 配置</button>
    {saved && <div role="status" className="row">已保存<PathCopy path={saved}/></div>}
    {open && <Confirm title="fio 工作负载画像" confirm="保存 .fio" close={()=>setOpen(false)} busy={busy}
      confirmDisabled={!data||!directory} onConfirm={()=>void run(async()=>{
        setCancelled(false)
        const path = await exportFio(session.id,device,directory)
        if (path) {setSaved(path);setOpen(false)}
        else setCancelled(true)
      })}>
      <label className="row">采集设备 <select aria-label="fio 采集设备" value={device} disabled={busy}
        onChange={(event)=>setDevice(event.target.value)}>
        {session.devices.map((item)=><option key={item}>{item}</option>)}
      </select></label>
      {profile.isPending && <p role="status">正在从所选设备的块轨迹提取画像…</p>}
      {data && <div className="stack">
        <p>{data.requests.toLocaleString()} 条请求 · 读 {data.read_percent.toFixed(1)}% · 写 {(100-data.read_percent).toFixed(1)}%</p>
        <p>{data.sequential_percent==null ? '相邻请求不足，顺序比例不可估' :
          '顺序 '+data.sequential_percent.toFixed(1)+'% · 随机 '+(100-data.sequential_percent).toFixed(1)+'%'}
          {' · 配置随机比例 '+data.percentage_random+'%'}</p>
        {data.late_requests>0 && <p className="muted">{data.late_requests} 条迟到请求只计入读写和块大小统计。</p>}
        <p>典型块大小 {data.block_sizes.map((item)=>formatBytes(item.bytes)+'（'+item.requests.toLocaleString()+'）').join('、')}</p>
        <p>fio 块大小 {data.fio_block_sizes.map((item)=>formatBytes(item.bytes)+'（'+item.percent+'%）').join('、')}</p>
        <p>设备平均 QD {data.avg_iodepth==null?'不可用':data.avg_iodepth.toFixed(2)+'（'+data.depth_basis+' → C）'}
          {' · 配置 iodepth '+data.iodepth}</p>
        <p><code>{data.rw}</code>{data.rw==='randrw' && ' · rwmixread '+data.rwmixread+'%'}
          {' · '+formatBytes(data.size_bytes)+' 测试文件 · '+data.runtime_seconds+' 秒'}</p>
      </div>}
      <div className="row">
        <button disabled={busy} onClick={()=>void run(async()=>{
          const choice=await pickFolder()
          if(typeof choice==='string')setDirectory(choice)
        })}>选择测试文件目录</button>
        {directory ? <PathCopy path={directory}/> : <span>尚未选择</span>}
      </div>
      <p className="muted">以后手动运行 fio 时，会在所选目录创建并使用独立测试文件，正常结束后删除该文件。</p>
      {cancelled && <p role="status">已取消保存，未写入文件。</p>}
      <ErrorNotice error={profile.error||error}/>
    </Confirm>}
  </div>
}
