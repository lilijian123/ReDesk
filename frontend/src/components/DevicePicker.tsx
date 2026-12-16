import { HardDrive } from 'lucide-react'
import type { CaptureDevice } from '../lib/contracts'
import { EmptyState } from './EmptyState'
import { PathCopy } from './PathCopy'

const roles = {system:'系统盘', swap:'交换区', readonly:'只读设备'}

export function DevicePicker({devices,selected,onChange,pending}: {
  devices:CaptureDevice[]; selected:string[]; onChange:(paths:string[])=>void; pending:boolean
}) {
  if (pending) return <span className="muted" role="status">正在识别设备…</span>
  if (!devices.length) return <EmptyState title="未发现可用块设备">请检查系统中可访问的 /dev 设备。</EmptyState>
  return <div className="capture-devices" role="group" aria-label="采集设备">
    {devices.map(({path,label,size,roles:types,suggested})=>{
      const checked = selected.includes(path)
      const usage = types?.map(type=>roles[type]).join(' · ') || '块设备'
      const capacity = size?.replace(/([KMGTPE])$/, ' $1iB') || (label!==path ? label : '')
      return <div className="capture-device" key={path} data-checked={checked}
        title={[path,label!==path && label,suggested && '目标进程正在使用'].filter(Boolean).join(' · ')}>
        <label>
          <input type="checkbox" value={path} checked={checked}
            aria-label={[path,usage,capacity].filter(Boolean).join(' · ')}
            onChange={event=>onChange(event.target.checked ? [...selected,path] : selected.filter(item=>item!==path))}/>
          <span className="capture-device-description">
            <strong><HardDrive size={14} aria-hidden="true"/>{path.replace(/^\/dev\//,'')}</strong>
            <small>{usage}{capacity && ' · '+capacity}</small>
          </span>
        </label>
        <PathCopy path={path} label="复制设备路径" iconOnly/>
      </div>
    })}
  </div>
}
