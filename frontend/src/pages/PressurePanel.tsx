import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ChartNoAxesCombined, ListFilter, Settings, ShieldCheck } from 'lucide-react'
import { AdvancedOptions } from '../components/AdvancedOptions'
import { DetailDrawer } from '../components/DetailDrawer'
import { InfoTip } from '../components/InfoTip'
import { MetricCard } from '../components/MetricCard'
import { Sparkline } from '../components/Sparkline'
import { StatusBadge } from '../components/StatusBadge'
import { ErrorNotice, useOperation } from '../components/ui'
import { GuardCurve, actionLabel } from './GuardTimeline'
import { PressureDiagnostics } from './PressureDiagnostics'
import type { DesktopState, Key, PressureGuardState, PressureProtection, PressureSample } from '../lib/contracts'
import { formatBytes } from '../lib/format'
import { desktop } from '../lib/tauri'

const metered = (value:number) => value.toFixed(2)+'%'

export function pressureLabel(kind:PressureProtection['kind']) {
  return kind==='temporary' ? '护栏临时接管' : '已有受管组收紧'
}

type Memory = DesktopState['memory']
type Reading = {at:number|null; percent:number|null; psi:number|null}

function useSystemHistory(memory:Memory) {
  const at = memory.updated??null
  const percent = memory.percent??null
  const psi = memory.pressure?.memory?.some??null
  const [history,setHistory] = useState<Reading[]>([])
  useEffect(()=>{
    setHistory(previous=>{
      const last = previous.at(-1)
      if (last?.at===at && last.percent===percent && last.psi===psi) return previous
      const next = {at,percent,psi}
      if (at===null || !last || last.at===null || at<last.at) return [next]
      if (at===last.at) return [...previous.slice(0,-1),next]
      // Desktop updates also include user actions. Only new sampler timestamps extend the series.
      if (at-last.at>2.5) return [...previous.slice(-58),{at:last.at+1,percent:null,psi:null},next]
      return [...previous.slice(-59),next]
    })
  },[at,percent,psi])
  return history
}

function PressureStats({sample}: {sample:PressureSample|null}) {
  const zram = sample?.zram
  return <AdvancedOptions title="系统压力与 ZRAM">
    <div className="memory-pressure-stats">
      {[{name:'内存',data:sample?.memory},{name:'I/O',data:sample?.io}].map(({name,data})=>
        <div key={name}>
          <strong>{name} PSI · avg10</strong>
          {data ? (['some','full'] as const).map(metric=><label key={metric}>
            {metric}<meter aria-label={name+' '+metric+' avg10'} min={0} max={100} value={data[metric]}/>
            {metered(data[metric])}
          </label>) : <span className="muted">暂无指标</span>}
        </div>)}
      <p>Swap　{sample?.swap ? formatBytes(sample.swap.used_bytes)+' / '+formatBytes(sample.swap.total_bytes) : '暂无指标'}</p>
      <p>ZRAM　{zram ? zram.devices ? '实际内存 '+formatBytes(zram.memory_bytes)+' · 逻辑数据 '+
        formatBytes(zram.logical_bytes)+' / '+formatBytes(zram.capacity_bytes) : '未启用' : '暂无指标'}</p>
    </div>
  </AdvancedOptions>
}

function GuardSettings({guard,sample,reason,selectedName,suggestion,onClose}: {
  guard:PressureGuardState|null; sample:PressureSample|null; reason?:string; selectedName?:string; suggestion?:string; onClose:()=>void
}) {
  const {run,busy,error} = useOperation()
  const config = guard?.config
  const [mode,setMode]=useState<'live'|'shadow'>(config?.mode??(config?.enabled?'live':'shadow'))
  const priority = useRef<HTMLTextAreaElement>(null)
  const inList = (name:string)=>config?.low_priority.includes(name.toLowerCase()) || config?.allowlist.includes(name.toLowerCase())
  const prefill = suggestion && !inList(suggestion) ? suggestion : undefined
  const recording = guard?.diagnostics?.experiment.recording
  function addName(name:string) {
    const field = priority.current!
    const names = field.value.split('\n').map(value=>value.trim()).filter(Boolean)
    if (!names.some(value=>value.toLowerCase()===name.toLowerCase())) field.value=[...names,name].join('\n')
    field.focus()
  }
  function saveForm(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!config || recording) return
    const data = new FormData(event.currentTarget)
    const names = (field:string) => String(data.get(field)??'').split('\n').map(name=>name.trim()).filter(Boolean)
    void run(async()=>{
      await desktop('pressure_guard_save',{enabled:data.has('enabled'),mode,threshold:Number(data.get('threshold')),
        low_priority:names('low_priority'),allowlist:names('allowlist')})
      onClose()
    })
  }
  return <DetailDrawer title="护栏设置" onClose={onClose} busy={busy}>
    <div className="memory-settings">
      {guard && config ? <>
        <form key={JSON.stringify(config)} onSubmit={saveForm}>
          <fieldset disabled={busy || !!recording} className="memory-guard-form">
            <div className="memory-inline">
              <label className="memory-inline"><input type="checkbox" name="enabled" defaultChecked={config.enabled}/>OOM 预防护栏</label>
              <InfoTip label="护栏触发原理">按内存 PSI some avg10 触发，I/O 仅供观察。按名单顺序和 RSS 从高到低选择一个至少占用 64 MiB 的合格进程。连续 5 次低于或等于阈值一半后恢复。</InfoTip>
            </div>
            <label>运行模式
              <select name="mode" value={mode} onChange={e=>setMode(e.target.value==='live'?'live':'shadow')}>
                <option value="shadow">演练（只观察）</option><option value="live">实控（写入软限额）</option>
              </select>
            </label>
            {mode==='live' && (config.mode??(config.enabled?'live':'shadow'))!=='live' &&
              <label className="memory-inline"><input type="checkbox" required/>确认后续启用时允许写入 memory.high</label>}
            {recording && <p role="status">诊断记录中。请先完成或取消记录，再修改策略。</p>}
            {reason && <p className="warning">{reason}</p>}
            {prefill && <p role="status">已填入 AI 建议。请核对同名进程，保存后才会生效。</p>}
            <label className="memory-threshold">内存压力阈值（%）
              <input name="threshold" type="number" min="0.1" max="100" step="any" defaultValue={config.threshold} required/>
            </label>
            <label>低优先级进程名 <small>按顺序，每行一个</small>
              <textarea name="low_priority" rows={4} ref={priority}
                defaultValue={(prefill ? [...config.low_priority,prefill] : config.low_priority).join('\n')}/>
            </label>
            {!prefill && selectedName && !inList(selectedName) && <button type="button" onClick={()=>addName(selectedName)}>
              将 {selectedName} 加入低优先级名单
            </button>}
            <label>白名单进程名 <small>每行一个，优先排除</small>
              <textarea name="allowlist" rows={3} defaultValue={config.allowlist.join('\n')}/>
            </label>
            <p className="memory-caution">{mode==='shadow'?'只记录本会收紧的合格进程和拟议软限额，不写 cgroup，也不回放动作。':'实控会收紧合格进程的内存软限额，可能使其变慢。'}{guard.active && '更改策略将先恢复当前接管的限额。'}</p>
            <button type="submit" className="primary">保存护栏策略</button>
          </fieldset>
        </form>
        <ErrorNotice error={error}/>
        {guard.message && <p role="status">{guard.message}</p>}
        {!!guard.events.length && <AdvancedOptions title={'护栏事件 · '+guard.events.length}>
          <ol className="memory-event-list">{guard.events.map(event=><li key={event.timestamp+'-'+event.action}>
            <strong>{new Date(event.timestamp*1000).toLocaleTimeString()} · {event.name} · {actionLabel(event)}</strong>
            <span>{pressureLabel(event.kind)} · {event.reason}</span>
          </li>)}</ol>
        </AdvancedOptions>}
      </> : <p className="muted">护栏服务不可用</p>}
      <PressureStats sample={sample}/>
    </div>
  </DetailDrawer>
}

function GuardStatus({guard,reason,linux,hasPsi}: {guard:PressureGuardState|null; reason?:string; linux:boolean; hasPsi:boolean}) {
  if (!linux || !guard) return <StatusBadge>{linux?'不可用':'仅 Linux'}</StatusBadge>
  if (guard.shadow_active) return <StatusBadge tone="info">演练命中 · 未写入</StatusBadge>
  if (guard.active) return <StatusBadge tone="info">正在接管</StatusBadge>
  if (!guard.config.enabled) return <StatusBadge>已关闭</StatusBadge>
  if (guard.paused) return <StatusBadge tone="warning">已暂停</StatusBadge>
  if (reason || !hasPsi) return <StatusBadge tone="warning">{guard.config.mode==='shadow'?'演练 · 受限':'已开启 · 受限'}</StatusBadge>
  if (!guard.config.low_priority.length) return <StatusBadge tone="warning">已开启 · 待配置</StatusBadge>
  return <StatusBadge tone="success">{guard.config.mode==='shadow'?'演练中':'已开启'}</StatusBadge>
}

export function PressurePanel({platform,memory,guard,reason,selectedName,selectedKey,recommendation,onRules}: {
  platform:string; memory:Memory; guard:PressureGuardState|null; reason?:string; selectedName?:string; selectedKey?:Key;
  recommendation?:{name?:string; id:string}; onRules:()=>void
}) {
  const {run,busy,error} = useOperation()
  const [dialog,setDialog] = useState<'settings'|'diagnostics'|null>(null)
  const request = useRef('')
  useEffect(()=>{
    if (recommendation && request.current!==recommendation.id) {
      request.current=recommendation.id
      setDialog('settings')
    }
  },[recommendation])
  const linux = platform==='Linux'
  const history = useSystemHistory(memory)
  const sample = memory.pressure
  const psi = sample?.memory
  const swap = sample?.swap
  const zram = sample?.zram
  const elevated = psi && guard && psi.some>=guard.config.threshold
  const recording = guard?.diagnostics?.experiment.recording
  const monitored = memory.percent!=null && memory.total>0
  const [delayed,setDelayed] = useState<number>()
  useEffect(()=>{
    const stamp = memory.updated
    if (stamp==null) return
    const timer = setTimeout(()=>setDelayed(stamp),5000)
    return ()=>clearTimeout(timer)
  },[memory.updated])
  const late = monitored && delayed!==undefined && delayed===memory.updated
  return <>
    <header className="memory-heading">
      <h1>内存监测</h1>
      <StatusBadge tone={late?'warning':monitored?'success':'neutral'}>{late?'采样延迟':monitored?'实时监测':'等待采样'}</StatusBadge>
      <div className="memory-actions">
        {linux && <>
          <button type="button" className="memory-action" onClick={()=>setDialog('diagnostics')} aria-haspopup="dialog">
            <ChartNoAxesCombined size={16} aria-hidden="true"/>{recording?'诊断记录中':'护栏诊断'}
          </button>
          <button type="button" className="memory-action" aria-haspopup="dialog" onClick={onRules}>
            <ListFilter size={16} aria-hidden="true"/>限额规则
          </button>
          <button type="button" className="memory-icon" title="护栏设置" aria-label="护栏设置" aria-haspopup="dialog"
            onClick={()=>setDialog('settings')}><Settings size={17} aria-hidden="true"/></button>
        </>}
        <InfoTip label="内存监测说明">约每秒采样一次。折线展示最近最多 60 次系统采样，缺测留空。进程 RSS 可能包含共享页，相加不等于整机已用内存。</InfoTip>
      </div>
    </header>
    <div className="memory-cards">
      <MetricCard label="内存使用率" value={monitored?memory.percent!.toFixed(1)+'%':'—'}>
        <Sparkline values={history.map(point=>point.percent)} label="内存使用率趋势"/>
        <span className="memory-caption">{monitored?'可用 '+formatBytes(memory.available)+' / '+formatBytes(memory.total):'暂无指标'}</span>
      </MetricCard>
      <MetricCard label="内存压力 PSI" help={<InfoTip label="PSI 指标说明">avg10 表示约 10 秒内的平均停顿占比。some 是至少一个任务受阻，full 是所有非空闲任务同时受阻。护栏只按内存 some 触发。</InfoTip>}
        value={psi ? <span className="memory-inline">{metered(psi.some)}
          {guard && <StatusBadge tone={elevated?'warning':'success'}>{elevated?'已达阈值':'阈值内'}</StatusBadge>}</span> : linux?'暂无指标':'仅 Linux'}>
        {psi && (guard && (guard.config.enabled || guard.events.length>0)
          ? <GuardCurve guard={guard} compact entries={history.flatMap(p=>p.at===null?[]:[[p.at,p.psi] as [number,number|null]])}/> : <Sparkline values={history.map(point=>point.psi)} label="内存压力趋势"/>)}
        <span className="memory-caption">I/O 压力　{sample?.io ? metered(sample.io.some) : '—'}</span>
      </MetricCard>
      <MetricCard label="Swap / ZRAM" help={<InfoTip label="交换区说明">Swap 显示已用量和总容量。ZRAM 显示压缩后实际占用的内存，逻辑数据量和容量可在护栏设置中查看。</InfoTip>}
        value={!linux?'仅 Linux':!swap?'暂无指标':swap.total_bytes ? <>{formatBytes(swap.used_bytes)} <small>/ {formatBytes(swap.total_bytes)}</small></>:'未启用'}>
        {!!swap?.total_bytes && <progress className="memory-gauge" aria-label="Swap 使用量" value={swap.used_bytes} max={swap.total_bytes}/>}
        <span className="memory-caption">ZRAM　{!zram?'—':zram.devices?formatBytes(zram.memory_bytes):'未启用'}</span>
      </MetricCard>
      <MetricCard label="OOM 护栏" help={<InfoTip label="护栏说明">只对低优先级名单中符合条件的进程设置内存软限额，一次接管一个进程。白名单优先排除。</InfoTip>}
        value={<GuardStatus guard={guard} reason={reason} linux={linux} hasPsi={!!psi}/>}>
        {linux && guard && <><span className="memory-guard-detail"><ShieldCheck size={16} aria-hidden="true"/>阈值 {guard.config.threshold}%</span>
          <span className="memory-caption">{guard.shadow_active?'拟收紧 '+guard.shadow_active.name:guard.active ? '接管 '+guard.active.name : guard.config.low_priority.length+' 个低优先级进程名'}</span></>}
      </MetricCard>
    </div>
    {linux && guard?.active && <div className="memory-restore" role="status">
      <strong>{pressureLabel(guard.active.kind)}</strong>
      <span>{guard.active.name} · PID {guard.active.key[0]} · memory.high {formatBytes(guard.active.high_bytes)}</span>
      {recording && <span className="warning">恢复将取消本段记录</span>}
      <button disabled={busy} onClick={()=>void run(async()=>{await desktop('pressure_guard_restore')})}>一键恢复</button>
    </div>}
    {linux && guard?.shadow_active && <div className="memory-restore" role="status">
      <strong>演练命中 · 未写入</strong>
      <span>{guard.shadow_active.name} · PID {guard.shadow_active.key[0]} · 拟议 memory.high {formatBytes(guard.shadow_active.high_bytes)}</span>
      <button disabled={busy} onClick={()=>void run(async()=>{await desktop('pressure_guard_restore')})}>结束本轮演练</button>
    </div>}
    {guard?.paused && <p className="memory-caution">本轮自动保护已暂停，压力回落后重新待命。</p>}
    {guard?.message && guard.message!==reason && <p className="memory-notice" role="status">{guard.message}</p>}
    <ErrorNotice error={error}/>
    {linux && dialog==='settings' && <GuardSettings guard={guard} sample={sample} reason={reason} selectedName={selectedName}
      suggestion={recommendation?.name} onClose={()=>setDialog(null)}/>}
    {linux && dialog==='diagnostics' && <PressureDiagnostics guard={guard} reason={reason} selectedKey={selectedKey}
      selectedName={selectedName} onClose={()=>setDialog(null)}/>}
  </>
}
