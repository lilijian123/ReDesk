import { useState } from 'react'
import { X } from 'lucide-react'
import { AdvancedOptions } from '../components/AdvancedOptions'
import { InfoTip } from '../components/InfoTip'
import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import { TraceFeaturesCard } from '../components/TraceFeaturesCard'
import { ErrorNotice, useOperation } from '../components/ui'
import type { Selected } from '../lib/contracts'
import { desktop, exportTrace, pickTraceFile } from '../lib/tauri'
import './Capture.css'

const guidance = {
  process:'perf 通过 block:block_rq_issue 记录当前进程树的块请求。',
  'pid-devices':'可添加文件来指定所在设备，留空则根据进程已打开的文件识别设备。只计入采集前后身份一致的线程，不含内核代写和期间新增或退出的线程。',
  file:'用 filefrag 获取 ext4 文件的物理扇区，仅保留命中这些扇区的设备请求。',
  device:'通过所选文件定位块设备，记录该设备的所有读写请求，不按文件或进程过滤。',
}
type Mode = keyof typeof guidance

export function BlockTrace({process}: {process:Selected}) {
  return <ShortCapture key={process.key.join(':')} process={process}/>
}

function ShortCapture({process}: {process:Selected}) {
  const capture = process.block_trace
  const [selectedMode,setMode] = useState<Mode>('process')
  const [selectedPath,setPath] = useState('')
  const active = capture?.active || capture?.stopping
  // 在其他页签切回时，已启动的会话范围以采集器为准，不套用表单的默认值。
  const mode = !active ? selectedMode : capture.whole_device ? 'device' : capture.path ? 'file'
    : capture.capture_devices?.length ? 'pid-devices' : selectedMode
  const path = active ? capture.path ?? selectedPath : selectedPath
  const [devicePaths,setDevicePaths] = useState<string[]>([])
  const [device,setDevice] = useState('')
  const [saved,setSaved] = useState<Awaited<ReturnType<typeof exportTrace>>>()
  const [showDetails,setShowDetails] = useState(false)
  const {busy,run,error,clearError} = useOperation()
  const choices = Object.keys(capture?.devices ?? {})
  const current = choices.includes(device) ? device : choices[0] ?? ''
  const needsFile = mode==='file'||mode==='device'
  const locked = busy || active
  const failed = capture?.partial || capture?.status.startsWith('采集失败')

  async function chooseFile() {
    const value = await pickTraceFile()
    if (typeof value!=='string') return
    if (mode==='pid-devices') setDevicePaths(items=>items.includes(value)?items:[...items,value])
    else setPath(value)
  }

  return <section className="panel block-trace" aria-label="短时块追踪">
    <div className="capture-line"><h2>短时块追踪</h2>
      <StatusBadge tone={failed?'danger':capture?.active?'success':'neutral'}>
        {capture?.stopping?'停止中':capture?.active?'采集中':failed?'受限':capture?.count?capture.count.toLocaleString()+' 条请求':'空闲'}
      </StatusBadge>
    </div>
    <div className="row">
      <select aria-label="块 I/O 采集范围" value={mode} disabled={locked} onChange={event=>{
        setMode(event.target.value as Mode)
        clearError()
      }}>
        <option value="process">进程树（perf）</option>
        <option value="pid-devices">指定 PID（blktrace）</option>
        <option value="file">ext4 文件（blktrace）</option>
        <option value="device">整设备（blktrace）</option>
      </select>
      <InfoTip key={mode} label="当前追踪模式说明">{guidance[mode]} 需要对应系统工具与已有授权。若 sudo 授权失败，请从完成授权的同一终端以普通用户启动 ReDesk。</InfoTip>
      {mode!=='process' && <button disabled={locked} onClick={()=>void run(chooseFile)}>
        {mode==='pid-devices'?'添加设备上的文件':'选择目标文件'}
      </button>}
      <button className={capture?.active?'capture-stop':'primary'} disabled={busy || capture?.stopping || (!capture?.active && needsFile && !path)}
        onClick={()=>void run(async()=>{
          setSaved(undefined)
          const enabled = !capture?.active
          const options = !enabled ? {} : mode==='pid-devices'
            ? {pid_devices:true,device_paths:devicePaths}
            : needsFile ? {path,whole_device:mode==='device'} : {}
          await desktop('block_trace',{key:process.key,enabled,...options})
        })}>{capture?.active?'停止采集':'开始采集'}</button>
    </div>
    <p className="muted">需系统工具与授权 · 最长 30 秒{!active && mode==='pid-devices' && !devicePaths.length && ' · 自动识别设备'}</p>
    {mode==='device' && <p className="warning">整设备采集可能包含其他进程的读写。</p>}
    {needsFile && path && <PathCopy path={path}/>}
    {mode==='pid-devices' && devicePaths.map(value=><div className="block-trace-file" key={value}>
      <PathCopy path={value}/>
      <button disabled={locked} title="移除文件" aria-label={'移除 '+value}
        onClick={()=>setDevicePaths(items=>items.filter(item=>item!==value))}><X size={15} aria-hidden="true"/></button>
    </div>)}
    <ErrorNotice error={error}/>
    {capture?.status && <p role={failed?'alert':'status'} className={failed?'warning':'muted'}>{capture.status}</p>}
    {/sudo.*(未授权|授权未完成|password is required)/i.test(error || capture?.status || '') &&
      <p className="warning">请在终端完成授权，再从同一终端以普通用户启动 ReDesk。</p>}
    {!!capture?.capture_devices?.length && <div className="row">{capture.capture_devices.map(item=><PathCopy key={item} path={item}/>)}
      {!!capture.attributed_threads && <span className="muted">已核验 {capture.attributed_threads} 个线程</span>}
    </div>}
    {!!choices.length && <div className="row">
      <select aria-label="导出设备" value={current} onChange={event=>setDevice(event.target.value)} disabled={locked}>
        {choices.map(id=><option key={id} value={id}>{id} · {capture?.devices[id]} 条</option>)}
      </select>
      <button disabled={locked || capture?.partial || !current} onClick={()=>void run(async()=>{
        setSaved(undefined)
        setSaved(await exportTrace(process.key,current))
      })}>导出 MQSim .trace</button>
      <InfoTip label="MQSim 轨迹说明">每个设备单独导出无表头的五列轨迹，相对时间单位为纳秒。</InfoTip>
    </div>}
    {saved && <div className="row" role="status">已导出 {saved.count.toLocaleString()} 条<PathCopy path={saved.path}/></div>}
    {saved===null && <p role="status">已取消导出，未写入文件。</p>}
    {capture?.features && <AdvancedOptions title="查看 I/O 特征" onToggle={setShowDetails}>
      {showDetails && <TraceFeaturesCard features={capture.features}/>}
    </AdvancedOptions>}
  </section>
}
