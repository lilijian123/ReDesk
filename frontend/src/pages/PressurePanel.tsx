import { type FormEvent } from 'react'
import { ErrorNotice, Panel, useOperation } from '../components/ui'
import { PressureDiagnostics } from './PressureDiagnostics'
import type { Key, PressureGuardConfig, PressureGuardState, PressureProtection, PressureSample } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'

const metered = (value:number) => value.toFixed(2)+'%'

export function pressureLabel(kind:PressureProtection['kind']) {
  return kind==='temporary' ? '护栏临时接管' : '已有受管组收紧'
}

export function PressurePanel({platform,sample,guard,reason,selectedName,selectedKey,recommendation}: {
  platform:string; sample:PressureSample|null; guard:PressureGuardState|null; reason?:string; selectedName?:string; selectedKey?:Key; recommendation?:{name:string; id:string};
}) {
  const {run,busy,error} = useOperation()
  const config = guard?.config
  const suggestedName = recommendation?.name.toLowerCase()
  const prefill = suggestedName && config && !config.low_priority.includes(suggestedName) && !config.allowlist.includes(suggestedName)
    ? recommendation : undefined
  const save = (next:PressureGuardConfig) => void run(async()=>{await desktop('pressure_guard_save',next)})
  function saveForm(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!config) return
    const data = new FormData(event.currentTarget)
    const names = (field:string) => String(data.get(field)??'').split('\n').map((name)=>name.trim()).filter(Boolean)
    save({...config,threshold:Number(data.get('threshold')),low_priority:names('low_priority'),allowlist:names('allowlist')})
  }
  const psi = [{name:'内存',data:sample?.memory}, {name:'I/O',data:sample?.io}]
  return <Panel title="系统压力与 ZRAM">
    {platform!=='Linux' ? <p className="muted">系统压力与 ZRAM 仅支持 Linux。</p> : <>
      <div className="row">
        {psi.map(({name,data})=><div key={name} className="stack">
          <strong>{name} PSI · avg10</strong>
          {data ? (['some','full'] as const).map((metric)=><label className="row" key={metric}>
            {metric} <meter aria-label={name+' '+metric+' avg10'} max={100} value={data[metric]}/> {metered(data[metric])}
          </label>) : <span className="muted">暂无指标</span>}
        </div>)}
        <div className="stack">
          <strong>Swap</strong>
          <span>{sample?.swap ? formatBytes(sample.swap.used_bytes)+' / '+formatBytes(sample.swap.total_bytes) : '暂无指标'}</span>
        </div>
        <div className="stack">
          <strong>ZRAM</strong>
          <span>{sample?.zram ? sample.zram.devices ? '实际内存 '+formatBytes(sample.zram.memory_bytes)+' · 逻辑数据 '+
            formatBytes(sample.zram.logical_bytes)+' / '+formatBytes(sample.zram.capacity_bytes) : '未启用' : '暂无指标'}</span>
        </div>
      </div>
      {guard && config && <div id="pressure-guard" className="stack">
        <label className="row"><input type="checkbox" checked={config.enabled} disabled={busy}
          onChange={(event)=>save({...config,enabled:event.target.checked})}/>OOM 预防护栏</label>
        <p className="muted">按内存 PSI some avg10 触发。I/O PSI 仅用于观察。每次保护一个明确列出的高内存进程。</p>
        {reason && <p className="muted">{reason}</p>}
        <details key={recommendation?.id} open={prefill ? true : undefined}>
          <summary>护栏策略</summary>
          <form className="row" key={JSON.stringify(config)} onSubmit={saveForm}>
            {prefill && <p className="muted">AI 建议已填入低优先级名单。请核对进程名，名单会匹配同名进程。</p>}
            <label>触发阈值（%） <input name="threshold" type="number" min=".1" max="100" step=".1"
              defaultValue={config.threshold} required/></label>
            <label>低优先级进程名（按顺序，每行一个） <textarea name="low_priority" rows={3}
              defaultValue={(prefill ? [...config.low_priority,prefill.name] : config.low_priority).join('\n')}/></label>
            <label>白名单进程名（每行一个） <textarea name="allowlist" rows={3}
              defaultValue={config.allowlist.join('\n')}/></label>
            <button disabled={busy}>保存护栏策略</button>
          </form>
          {!prefill && selectedName && !config.low_priority.includes(selectedName.toLowerCase()) &&
            <button disabled={busy} onClick={()=>save({...config,low_priority:[...config.low_priority,selectedName]})}>
              将 {selectedName} 加入低优先级规则
            </button>}
        </details>
        {guard.active && <div className="row" role="status">
          <strong>{pressureLabel(guard.active.kind)}</strong>
          <span>{guard.active.name} · PID {guard.active.key[0]} · memory.high {formatBytes(guard.active.high_bytes)}</span>
          <button disabled={busy} onClick={()=>void run(async()=>{await desktop('pressure_guard_restore')})}>一键恢复</button>
        </div>}
        {guard.paused && <p className="muted">本轮已暂停自动保护，压力回落后重新待命。</p>}
        {!!guard.message && <p role="status">{guard.message}</p>}
        {!!guard.events.length && <details><summary>护栏事件</summary><ul>
          {guard.events.map((event)=><li key={event.timestamp+'-'+event.action}>
            {new Date(event.timestamp*1000).toLocaleTimeString()} · {pressureLabel(event.kind)} · {event.name}
            {' · '+(event.action==='restore'?'恢复':'触发')+' · '+event.reason}
          </li>)}
        </ul></details>}
        <details>
          <summary>护栏效果诊断</summary>
          {guard.diagnostics ? <PressureDiagnostics data={guard.diagnostics} guardEnabled={config.enabled}
            selectedKey={selectedKey} selectedName={selectedName}/> : <p className="muted">诊断需要 Linux 原生监测服务。</p>}
        </details>
        <ErrorNotice error={error}/>
      </div>}
    </>}
  </Panel>
}
