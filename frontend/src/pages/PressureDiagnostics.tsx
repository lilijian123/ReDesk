import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { AdvancedOptions } from '../components/AdvancedOptions'
import { DetailDialog } from '../components/DetailDrawer'
import { EmptyState } from '../components/EmptyState'
import { InfoTip } from '../components/InfoTip'
import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import { Confirm, ErrorNotice, useOperation } from '../components/ui'
import type { GuardDiagnostics, GuardEffect, GuardPhase, GuardPsi, Key, PressureGuardState, StallMetrics } from '../lib/contracts'
import { GuardTimeline } from './GuardTimeline'
import { formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'

const time = (value:number) => new Date(value*1000).toLocaleTimeString()
const psi = (value:GuardPsi|null) => value
  ? 'some '+value.some.avg10.toFixed(2)+'% · full '+value.full.avg10.toFixed(2)+'%'
  : '不可用'
const limit = (value:string|null) => value===null ? '不可读' : value==='max' ? '不限' : formatBytes(Number(value))

function Timeline({item}: {item:GuardEffect}) {
  return <article className="memory-effect">
    <div className="memory-inline">
      <strong>{item.name} · PID {item.key[0]}</strong>
      <StatusBadge tone={item.restored_at===null?'info':'neutral'}>{item.restored_at===null?'接管中':'已恢复'}</StatusBadge>
    </div>
    <PathCopy path={item.group}/>
    <ol className="memory-event-list">
      <li>{time(item.started_at)} · 内存压力达到 {item.trigger_some.toFixed(2)}%
        <span>memory.high　{limit(item.before_high)} → {formatBytes(item.high_bytes)}</span>
      </li>
      {item.first_high_at!==null && <li>{time(item.first_high_at)} · 内核 high 计数首次增长</li>}
      <li>{item.events_delta
        ? '增量 · high '+item.events_delta.high+' · max '+item.events_delta.max+' · oom '+item.events_delta.oom
        : '组级 memory.events 增量不可用'}</li>
      {item.restored_at!==null && <li>{time(item.restored_at)} · {item.restore_reason}
        {item.restored_high!==null && ' · 恢复后 memory.high '+limit(item.restored_high)}</li>}
    </ol>
    <p>整机 PSI avg10　{psi(item.system_start)} → {psi(item.system_latest)}</p>
    <p>目标组 PSI avg10　{item.group_start.psi || item.group_latest.psi
      ? psi(item.group_start.psi)+' → '+psi(item.group_latest.psi)
      : '当前内核或 cgroup 未提供可读的 memory.pressure'}</p>
  </article>
}

const metrics = [
  {key:'some_stall_us',label:'some 停顿',unit:'ms',scale:1000},
  {key:'full_stall_us',label:'full 停顿',unit:'ms',scale:1000},
  {key:'some_avg10',label:'some avg10',unit:'%',scale:1},
  {key:'full_avg10',label:'full avg10',unit:'%',scale:1},
] as const

function DifferenceRows({title,before,after,difference}: {
  title:string; before:StallMetrics|null; after:StallMetrics|null; difference:StallMetrics|null
}) {
  return <tbody>
    <tr className="memory-compare-group"><th colSpan={4} scope="rowgroup">{title}</th></tr>
    {metrics.map(({key,label,scale,unit})=>{
      const max = Math.max(before?.[key]??0,after?.[key]??0)
      const delta = difference ? difference[key]/scale : null
      return <tr key={key}>
        <th scope="row">{label} <small>{unit}</small></th>
        {[before,after].map((value,i)=><td key={i}>
          {value ? <>
            {(value[key]/scale).toFixed(2)}
            <span className="memory-compare-bar" aria-hidden="true">
              <span style={{width:(max?100*value[key]/max:0)+'%'}}/>
            </span>
          </> : '—'}
        </td>)}
        <td data-change={delta===null || Math.abs(delta)<.005?'none':delta>0?'less':'more'}>
          {delta===null?'—':<>{delta>0?'+':''}{delta.toFixed(2)} <small>{unit==='%'?'百分点':unit}</small></>}
        </td>
      </tr>
    })}
  </tbody>
}

type Experiment = GuardDiagnostics['experiment']

function Comparison({experiment}: {experiment:Experiment}) {
  const {baseline,enabled,comparison} = experiment
  if (!baseline) return null
  return <section className="memory-comparison">
    <div className="memory-inline">
      <h3>压力对比</h3>
      <InfoTip label="对比指标说明">停顿为 PSI total 增量，avg10 为本段样本均值。some 表示至少一个任务受阻，full 表示所有非空闲任务同时受阻。条形在同一行内比较。high 仅计入护栏接管组。</InfoTip>
    </div>
    <p className="muted">护栏关闭 {baseline.duration_seconds.toFixed(1)} 秒
      {enabled && ' · 开启 '+enabled.duration_seconds.toFixed(1)+' 秒'}　减少量 = 关闭 − 开启</p>
    {baseline.foreground && <>
      <div className="memory-inline">前台组 · PID {baseline.foreground.key[0]}<PathCopy path={baseline.foreground.path}/></div>
      {(!baseline.foreground_psi || (enabled && !enabled.foreground_psi)) &&
        <p className="memory-caution">组级 memory.pressure 不可用，仅能对比整机数据。</p>}
    </>}
    <div className="memory-compare-scroll" role="region" tabIndex={0} aria-label="护栏开关对比表">
      <table className="memory-compare-table">
        <thead><tr><th scope="col">指标</th><th scope="col">护栏关闭</th><th scope="col">护栏开启</th><th scope="col">减少量</th></tr></thead>
        <DifferenceRows title="整机" before={baseline.system} after={enabled?.system??null} difference={comparison?.system??null}/>
        {baseline.foreground && (baseline.foreground_psi || enabled?.foreground_psi) &&
          <DifferenceRows title="前台组" before={baseline.foreground_psi}
            after={enabled?.foreground_psi??null} difference={comparison?.foreground??null}/>}
        <tbody><tr><th scope="row">接管组 high 增量</th><td>{baseline.guard_high??'—'}</td><td>{enabled?.guard_high??'—'}</td><td>—</td></tr></tbody>
      </table>
    </div>
    {enabled && <p className="muted">负数表示停顿增加。负载差异也会影响结果，不能仅据此判断护栏效果。</p>}
  </section>
}

function Recording({recording,seconds}: {recording:NonNullable<Experiment['recording']>; seconds:number}) {
  const [now,setNow] = useState(Date.now)
  useEffect(()=>{
    const timer = setInterval(()=>setNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[])
  const elapsed = Math.max(0,Math.floor(now/1000-recording.started_at))
  return <div className="memory-recording">
    <p role="status">正在记录{recording.phase==='baseline'?'对照组':'实验组'} · 开始于 {time(recording.started_at)}</p>
    <progress className="memory-gauge" aria-label="本段记录进度" value={Math.min(elapsed,seconds)} max={seconds}/>
    <span>{elapsed<seconds ? elapsed+' / '+seconds+' 秒' : '等待采样完成'}</span>
  </div>
}

export function PressureDiagnostics({guard,reason,selectedKey,selectedName,onClose}: {
  guard:PressureGuardState|null; reason?:string; selectedKey?:Key; selectedName?:string; onClose:()=>void
}) {
  const {run,busy,error} = useOperation()
  const [trackForeground,setTrackForeground] = useState(false)
  const [replace,setReplace] = useState<GuardPhase|null>(null)
  const data = guard?.diagnostics
  if (!guard || !data) return <DetailDialog title="护栏效果诊断" onClose={onClose}>
    {guard && <GuardTimeline guard={guard}/>}
    <EmptyState title="实控对比不可用">开关对比需要 Linux 原生监测服务。</EmptyState>
  </DetailDialog>
  const {experiment,active,history} = data
  const {config,paused} = guard
  const {baseline,enabled,recording} = experiment
  const stage = enabled?2:baseline?1:0
  function start(phase:GuardPhase) {
    void run(async()=>{
      await desktop('pressure_experiment_start',{phase,foreground:phase==='baseline' && trackForeground?selectedKey:undefined})
      setReplace(null)
    })
  }
  const locked = busy || !!recording
  return <DetailDialog title="护栏效果诊断" onClose={onClose} busy={busy}>
    <div className="memory-diagnostics">
      <GuardTimeline guard={guard}/>
      <ol className="memory-steps" aria-label="实验步骤">
        {['关闭护栏 · 对照','开启护栏 · 实验','对比结果'].map((label,index)=>
          <li key={label} aria-current={index===stage?'step':undefined} data-complete={index<stage}>
            <span>{index<stage?<Check size={14} aria-hidden="true"/>:index+1}</span>{label}
          </li>)}
      </ol>
      <div className="memory-inline">
        <strong>每段约 {experiment.seconds} 秒，保持两段负载一致</strong>
        <InfoTip label="实验说明">实验组沿用对照组的前台进程与 cgroup，并统计组内所有任务的停顿。整机数据包含后台任务。记录和结果只保留至退出应用。</InfoTip>
      </div>
      <div className="memory-inline">
        <StatusBadge tone={config.enabled?'info':'neutral'}>{config.enabled?(config.mode==='shadow'?'演练已开启':'护栏已开启'):'护栏已关闭'}</StatusBadge>
        <button type="button" disabled={locked} onClick={()=>void run(async()=>{
          await desktop('pressure_guard_save',{...config,enabled:!config.enabled})
        })}>{config.enabled?'关闭护栏':'开启护栏'}</button>
        <span className="muted">{config.mode==='shadow'?'演练只记录拟议动作，不参与实控效果对比。':config.enabled?'关闭将恢复接管组的软限额。':'开启后可能降低名单内进程的速度。'}</span>
      </div>
      {reason && <p className="memory-caution">{reason}</p>}
      {paused && <p className="memory-caution">护栏已暂停。压力回落后才能记录实验组。</p>}
      {!config.low_priority.length && <p className="memory-caution">未配置低优先级进程，护栏不会接管任务。</p>}
      {selectedKey && !config.enabled && !recording && <label className="memory-inline">
        <input type="checkbox" name="foreground" checked={trackForeground} disabled={busy}
          onChange={event=>setTrackForeground(event.target.checked)}/>记录所选进程的 cgroup · {selectedName} · PID {selectedKey[0]}
      </label>}
      {!selectedKey && !baseline && !recording && <p className="muted">当前仅记录整机。先选择前台进程可同时记录所在组。</p>}
      {recording && <Recording recording={recording} seconds={experiment.seconds}/>}
      <div className="memory-inline">
        <button type="button" className={!config.enabled?'primary':''}
          disabled={locked||config.enabled||(trackForeground&&!selectedKey)}
          onClick={()=>baseline?setReplace('baseline'):start('baseline')}>记录对照（护栏关闭）</button>
        <button type="button" className={config.enabled && baseline?'primary':''}
          disabled={locked||config.mode==='shadow'||!config.enabled||!baseline||paused||!!reason}
          onClick={()=>enabled?setReplace('enabled'):start('enabled')}>记录实验（护栏开启）</button>
        {recording && <button type="button" disabled={busy}
          onClick={()=>void run(async()=>{await desktop('pressure_experiment_cancel')})}>取消记录</button>}
      </div>
      {recording && <p className="muted">关闭窗口后仍会继续记录。取消将放弃本段数据。</p>}
      <ErrorNotice error={(!replace && error)||experiment.error}/>
      {replace && <Confirm title="重新记录" confirm="重新记录" busy={busy} close={()=>setReplace(null)} onConfirm={()=>start(replace)}>
        <p>重新记录将覆盖已有{replace==='baseline'?'对照组和实验组':'实验组'}数据，旧结果无法恢复。</p>
        <ErrorNotice error={error}/>
      </Confirm>}
      <Comparison experiment={experiment}/>
      <AdvancedOptions title={'实控组内核指标 · '+(history.length+(active?1:0))} defaultOpen={!!active}>
        {!history.length && !active && <EmptyState title="本次运行暂无护栏触发记录"/>}
        {active && <Timeline key={active.id} item={active}/>}
        {[...history].reverse().map(item=><Timeline key={item.id} item={item}/>)}
      </AdvancedOptions>
    </div>
  </DetailDialog>
}
