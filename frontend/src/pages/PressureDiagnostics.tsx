import { useState } from 'react'
import type { GuardDiagnostics, GuardEffect, GuardPhase, GuardPsi, Key, StallMetrics } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'
import { ErrorNotice, useOperation } from '../components/ui'

const time = (value:number) => new Date(value*1000).toLocaleTimeString()
const psi = (value:GuardPsi|null) => value
  ? 'some '+value.some.avg10.toFixed(2)+'% · full '+value.full.avg10.toFixed(2)+'%'
  : '不可用'
const limit = (value:string|null) => value===null ? '不可读' : value==='max' ? '不限' : formatBytes(Number(value))

function Timeline({item}: {item:GuardEffect}) {
  return <article className="panel stack">
    <p><strong>{item.name} · PID {item.key[0]}</strong> <code className="pressure-group">{item.group}</code></p>
    <ol className="pressure-timeline">
      <li>
        {time(item.started_at)} · 内存 PSI some avg10 {item.trigger_some.toFixed(2)}% 达到阈值，
        memory.high {limit(item.before_high)} → {formatBytes(item.high_bytes)}
      </li>
      {item.first_high_at!==null && <li>{time(item.first_high_at)} · 首次观测到内核 high 计数增长</li>}
      <li>{item.events_delta
        ? '计数增量 · high '+item.events_delta.high+' · max '+item.events_delta.max+' · oom '+item.events_delta.oom
        : '组级 memory.events 增量不可用'}</li>
      {item.restored_at!==null && <li>{time(item.restored_at)} · {item.restore_reason}
        {item.restored_high!==null && ' · 恢复后 memory.high '+limit(item.restored_high)}</li>}
    </ol>
    <p className="muted">整机 PSI avg10 · {psi(item.system_start)} → {psi(item.system_latest)}</p>
    <p className="muted">目标组 PSI avg10 · {item.group_start.psi || item.group_latest.psi
      ? psi(item.group_start.psi)+' → '+psi(item.group_latest.psi)
      : '当前内核或 cgroup 未提供可读的 memory.pressure'}</p>
  </article>
}

const metrics = [
  {key:'some_stall_us', label:'some 停顿累计（ms）', scale:1000},
  {key:'full_stall_us', label:'full 停顿累计（ms）', scale:1000},
  {key:'some_avg10', label:'some avg10 样本均值（%）', scale:1},
  {key:'full_avg10', label:'full avg10 样本均值（%）', scale:1},
] as const

function DifferenceRows({title,before,after,difference}: {
  title:string; before:StallMetrics|null; after:StallMetrics|null; difference:StallMetrics|null;
}) {
  return metrics.map(({key,label,scale})=><tr key={key}>
    <th scope="row">{title} · {label}</th>
    {[before,after,difference].map((measure,index)=><td key={index}>
      {measure ? (measure[key]/scale).toFixed(2) : '—'}
    </td>)}
  </tr>)
}

export function PressureDiagnostics({data,guardEnabled,selectedKey,selectedName}: {
  data:GuardDiagnostics; guardEnabled:boolean; selectedKey?:Key; selectedName?:string;
}) {
  const {run,busy,error} = useOperation()
  const [trackForeground,setTrackForeground] = useState(false)
  const {experiment,active,history} = data
  const {baseline,enabled,comparison,recording} = experiment
  function start(phase:GuardPhase) {
    void run(async()=>{await desktop('pressure_experiment_start',{phase,foreground:phase==='baseline'&&trackForeground?selectedKey:undefined})})
  }

  return <div className="stack pressure-diagnostics">
    <h3>事件时间线</h3>
    {!history.length && !active && <p className="muted">本次运行尚无护栏触发记录。</p>}
    {[...history,...(active ? [active] : [])].map((item)=><Timeline key={item.id} item={item}/>)}
    <h3>护栏开关对照</h3>
    <p className="muted">每段约 {experiment.seconds} 秒。先关闭护栏记录对照组，再开启护栏记录实验组。两次请运行相同的前后台负载。实验组沿用对照组记录的前台进程和 cgroup。</p>
    <p className="muted">仅在勾选前台 cgroup 时统计该组内所有任务的停顿。整机数据包含后台任务。记录和结果保留至退出应用。</p>
    <label className="row"><input type="checkbox" checked={trackForeground} disabled={!!recording || guardEnabled || !selectedKey}
      onChange={(event)=>setTrackForeground(event.target.checked)}/>
      {selectedKey ? '记录所选进程的 cgroup · '+selectedName+' · PID '+selectedKey[0] : '在进程列表中选中前台进程后，可记录其 cgroup'}</label>
    <div className="row">
      <button type="button" disabled={busy||!!recording||guardEnabled||(trackForeground&&!selectedKey)} onClick={()=>start('baseline')}>记录对照（护栏关闭）</button>
      <button type="button" disabled={busy||!!recording||!guardEnabled||!baseline} onClick={()=>start('enabled')}>记录实验（护栏开启）</button>
      {recording && <button type="button" disabled={busy}
        onClick={()=>void run(async()=>{await desktop('pressure_experiment_cancel')})}>取消记录</button>}
    </div>
    {recording && <p role="status">正在记录{recording.phase==='baseline'?'对照组':'实验组'} · 开始于 {time(recording.started_at)}</p>}
    <ErrorNotice error={error||experiment.error}/>
    {baseline && <div className="stack">
      <p className="muted">实际记录时长 · 关闭 {baseline.duration_seconds.toFixed(1)} 秒
        {enabled && ' · 开启 '+enabled.duration_seconds.toFixed(1)+' 秒'}。</p>
      {baseline.foreground && <p className="pressure-group">前台 cgroup · <code>{baseline.foreground.path}</code></p>}
      {baseline.foreground && (!baseline.foreground_psi || (enabled && !enabled.foreground_psi)) &&
        <p className="muted">组级 memory.pressure 在记录期间不可用，仅能对比整机数据。</p>}
      <div className="scroll-frame"><div className="pressure-comparison-scroll">
        <table className="pressure-comparison">
          <thead><tr><th scope="col">指标</th><th scope="col">护栏关闭</th><th scope="col">护栏开启</th><th scope="col">减少量</th></tr></thead>
          <tbody>
            <DifferenceRows title="整机" before={baseline.system} after={enabled?.system??null} difference={comparison?.system??null}/>
            {baseline.foreground && <DifferenceRows title="前台组" before={baseline.foreground_psi}
              after={enabled?.foreground_psi??null} difference={comparison?.foreground??null}/>}
            <tr><th scope="row">护栏接管组 high 增量</th><td>{baseline.guard_high??'—'}</td><td>{enabled?.guard_high??'—'}</td><td>—</td></tr>
          </tbody>
        </table>
      </div></div>
      <p className="muted">减少量为关闭值减开启值。停顿使用 PSI total 增量，avg10 项的减少量以百分点计。high 仅计入护栏接管组；窗口内负载差异也会影响结果。</p>
    </div>}
  </div>
}
