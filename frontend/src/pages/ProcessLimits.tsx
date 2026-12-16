import { useRef, useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CopyCommand } from '../components/CopyCommand'
import { DetailDrawer } from '../components/DetailDrawer'
import { EmptyState } from '../components/EmptyState'
import { InfoTip } from '../components/InfoTip'
import { PathCopy } from '../components/PathCopy'
import { StatusBadge } from '../components/StatusBadge'
import { Confirm, ErrorNotice, useDesktop, useOperation } from '../components/ui'
import type { AiAction, Key, LimitRule, LimitRuleDraft, ProcessLimits } from '../lib/contracts'
import { desktop } from '../lib/tauri'
import { formatBytes } from '../lib/format'

const dimensions = {exe:'可执行文件路径',name:'进程名',cmdline:'命令行关键词'}
const MiB = 1024**2

function readLimits(values: FormData): ProcessLimits {
  const number = (name:string) => values.get(name) ? Number(values.get(name)) : undefined
  const bytes = (name:string) => values.get(name) ? Math.round(Number(values.get(name))*MiB) : undefined
  return {cpu_cores:number('cpu'),cpu_weight:number('weight'),memory_high:bytes('high'),memory_max:bytes('max'),
    device:String(values.get('device')||'')||undefined,read_bps:bytes('read'),write_bps:bytes('write'),
    memory_bytes:bytes('memory'),hard_memory:values.get('hard')==='on'}
}

function limitError(limits:ProcessLimits) {
  const {cpu_cores,cpu_weight,memory_high,memory_max,memory_bytes,device,read_bps,write_bps} = limits
  if ([cpu_cores,cpu_weight,memory_high,memory_max,memory_bytes,read_bps,write_bps].every(item=>item==null)) return '请至少填写一项限额。'
  if (memory_high!=null && memory_max!=null && memory_high>memory_max) return '内存软限额不能超过硬限额。'
  if ((read_bps!=null || write_bps!=null) && !device) return '设置 I/O 限额时请填写设备（major:minor）。'
  return ''
}

function LimitFields({limits={},caps={cpu:true,memory:true,io:true},linux=true}: {
  limits?:ProcessLimits; caps?:{cpu?:boolean; memory?:boolean; io?:boolean}; linux?:boolean
}) {
  const mib = (bytes?:number|null) => bytes==null ? undefined : bytes/MiB
  return <div className="memory-limit-fields">
    <label>CPU 核心当量
      <input type="number" name="cpu" min="0.01" step="0.01" disabled={!caps.cpu} defaultValue={limits.cpu_cores??undefined}/>
    </label>
    {linux ? <>
      <label>CPU 权重
        <input type="number" name="weight" placeholder="1–10000" min="1" max="10000" step="1" disabled={!caps.cpu} defaultValue={limits.cpu_weight??undefined}/>
      </label>
      <label>内存软限额 MiB
        <input type="number" name="high" min="0.000001" step="any" disabled={!caps.memory} defaultValue={mib(limits.memory_high)}/>
      </label>
      <label>内存硬限额 MiB
        <input type="number" name="max" min="0.000001" step="any" disabled={!caps.memory} defaultValue={mib(limits.memory_max)}/>
      </label>
    </> : <>
      <label>内存 MiB<input type="number" name="memory" min="1" disabled={!caps.memory} defaultValue={mib(limits.memory_bytes)}/></label>
      <label><input type="checkbox" name="hard" disabled={!caps.memory} defaultChecked={limits.hard_memory}/> 硬限额</label>
    </>}
    <label className="memory-full">设备 major:minor
      <input name="device" placeholder="主设备号:次设备号" pattern="[0-9]+:[0-9]+" disabled={!caps.io} defaultValue={limits.device??undefined}/>
    </label>
    <label>读取 MiB/s<input type="number" name="read" min="0.000001" step="any" disabled={!caps.io} defaultValue={mib(limits.read_bps)}/></label>
    <label>写入 MiB/s<input type="number" name="write" min="0.000001" step="any" disabled={!caps.io} defaultValue={mib(limits.write_bps)}/></label>
  </div>
}

function RuleFields({rule}: {rule?: Partial<LimitRuleDraft>}) {
  return <>
    <input name="ruleName" aria-label="规则名称" placeholder="规则名称" defaultValue={rule?.name} required/>
    <select name="dimension" aria-label="匹配方式" defaultValue={rule?.dimension??'name'}>
      {Object.entries(dimensions).map(([value,label])=><option key={value} value={value}>{label}</option>)}
    </select>
    <input name="matchValue" aria-label="匹配值" placeholder="匹配值" defaultValue={rule?.value} required/>
  </>
}

function readRule(values: FormData, limits: ProcessLimits): LimitRuleDraft {
  return {name:String(values.get('ruleName')),dimension:values.get('dimension') as LimitRuleDraft['dimension'],
    value:String(values.get('matchValue')),limits}
}

function LimitsSummary({limits}: {limits:ProcessLimits}) {
  return <div className="memory-settings">
    {limits.cpu_cores!=null && <p>CPU 核心当量 {limits.cpu_cores}</p>}
    {limits.cpu_weight!=null && <p>CPU 权重 {limits.cpu_weight}</p>}
    {limits.memory_bytes!=null && <p>内存 {formatBytes(limits.memory_bytes)}{limits.hard_memory?'（硬限额）':''}</p>}
    {limits.memory_high!=null && <p>内存软限额 {formatBytes(limits.memory_high)}</p>}
    {limits.memory_max!=null && <p>内存硬限额 {formatBytes(limits.memory_max)}</p>}
    {limits.device && <p>设备 {limits.device}
      {limits.read_bps!=null && ' · 读取 '+formatBytes(limits.read_bps)+'/s'}
      {limits.write_bps!=null && ' · 写入 '+formatBytes(limits.write_bps)+'/s'}</p>}
    <p className="memory-caution">限额可能使任务变慢。{(limits.memory_max!=null || limits.hard_memory) && '内存硬限额可能触发内核 OOM，导致进程终止、未保存的数据丢失。'}</p>
  </div>
}

export function RuleDrawer({close}: {close:()=>void}) {
  const {run,busy,error,clearError} = useOperation()
  const rules = useQuery({queryKey:['process-limit-rules'],queryFn:()=>desktop('process_limit_rules')})
  const [invalid,setInvalid] = useState('')
  const [editing,setEditing] = useState<LimitRule|'new'|null>(null)
  const [plan,setPlan] = useState<{remove:LimitRule}|{save:LimitRuleDraft}|null>(null)
  function preview(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const draft = readRule(values, readLimits(values))
    const validation = limitError(draft.limits)
    setInvalid(validation)
    if (validation) return
    const id = editing && editing!=='new' ? editing.id : undefined
    clearError()
    setPlan({save:{...draft,id}})
  }
  return <DetailDrawer title="限额规则" onClose={close} busy={busy}>
    <div className="memory-settings">
      <div className="memory-inline">
        <strong>自动匹配</strong>
        <InfoTip label="规则优先级">依次匹配可执行文件路径、进程名、命令行关键词。同类规则取最后保存的一条。临时限额优先。</InfoTip>
        {!editing && <button className="primary" disabled={busy} onClick={()=>setEditing('new')}>新增规则</button>}
      </div>
      <ErrorNotice error={rules.error}/>
      {rules.isPending && <p role="status">正在读取规则</p>}
      {!editing && rules.data?.length===0 && <EmptyState title="暂无限额规则"/>}
      {editing ? <form className="memory-settings" key={editing==='new'?'new':editing.id} onSubmit={preview}>
        <RuleFields rule={editing==='new'?undefined:editing}/>
        <LimitFields limits={editing==='new'?undefined:editing.limits}/>
        <ErrorNotice error={invalid}/>
        <p className="memory-caution">保存后，所有匹配的进程都将自动应用规则。</p>
        <div className="memory-inline">
          <button type="button" disabled={busy} onClick={()=>{setEditing(null);setInvalid('');clearError()}}>取消编辑</button>
          <button className="primary" disabled={busy}>预览规则</button>
        </div>
      </form> : rules.data?.map(rule=><article className="memory-rule" key={rule.id}>
        <strong>{rule.name}</strong>
        <div>{dimensions[rule.dimension]} · {rule.dimension==='exe'?<PathCopy path={rule.value}/>:rule.value}</div>
        <div className="memory-inline">
          <button disabled={busy} onClick={()=>setEditing(rule)}>编辑</button>
          <button disabled={busy} onClick={()=>{clearError();setPlan({remove:rule})}}>删除</button>
        </div>
      </article>)}
      {plan && <Confirm title={'remove' in plan?'删除限额规则':'确认限额规则'}
        confirm={'remove' in plan?'确认删除':'保存规则'} danger={'remove' in plan} busy={busy} close={()=>{setPlan(null);clearError()}}
        onConfirm={()=>void run(async()=>{
          if ('remove' in plan) await desktop('process_limit_rule_delete',{id:plan.remove.id})
          else await desktop('process_limit_rule_save',plan.save)
          setEditing(null)
          setPlan(null)
          await rules.refetch()
        })}>
        {'remove' in plan ? <>
          <p>{plan.remove.name} · {dimensions[plan.remove.dimension]}：{plan.remove.value}</p>
          <p>删除后该规则不再生效，匹配的进程可能解除限额或改用其他规则。此操作无法撤销。</p>
        </> : <>
          <p>{plan.save.name} · {dimensions[plan.save.dimension]}：{plan.save.value}</p>
          <p>此规则会持久保存，并在刷新时自动应用到所有匹配的进程。</p>
          <LimitsSummary limits={plan.save.limits}/>
        </>}
        <ErrorNotice error={error}/>
      </Confirm>}
    </div>
  </DetailDrawer>
}

export function CgroupHelp() {
  return <details className="memory-delegation">
    <summary>排查 cgroup v2 委派</summary>
    <p>先核对 cgroup 版本和当前进程所处的子树。若未获委派，请让管理员提供 systemd Delegate=yes 或专用委派子树，再设置 REDESK_CGROUP_ROOT 后重启。不要用 sudo 启动整个应用。</p>
    <CopyCommand command="stat -fc %T /sys/fs/cgroup; cat /proc/self/cgroup"/>
  </details>
}

type SuggestedLimit = Extract<AiAction, {limits:ProcessLimits}>

export type LimitTarget = {key:Key; name:string; recommendation?:SuggestedLimit}

export function LimitDrawer({target,close}: {target:LimitTarget; close:()=>void}) {
  const {boot,state:{control}} = useDesktop('control')
  const linux = boot.platform==='Linux'
  const {run,busy,error,clearError} = useOperation()
  const [plan,setPlan] = useState<ProcessLimits|'clear'|null>(null)
  const [persist,setPersist] = useState(false)
  const [invalid,setInvalid] = useState('')
  const [result,setResult] = useState('')
  const ruleForm = useRef<HTMLFormElement>(null)
  const caps = control.capabilities
  const managed = control.managed.find(item=>item.key[0]===target.key[0] && item.key[1]===target.key[1] && item.active)
  const {recommendation} = target
  function preview(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    clearError()
    setResult('')
    const limits = readLimits(new FormData(event.currentTarget))
    const validation = limitError(limits)
    setInvalid(validation)
    if (validation) return
    setPersist(linux && recommendation?.kind==='save_rule')
    setPlan(limits)
  }
  return <DetailDrawer title="设置限额" onClose={close} busy={busy}>
    <div className="memory-settings">
      <div className="memory-inline">
        <strong>{target.name} · PID {target.key[0]}</strong>
        {managed && <StatusBadge tone="info">{managed.rule?'命中规则：'+managed.rule.name:'临时限额'}</StatusBadge>}
        <InfoTip label="限额口径">{caps.scope}　I/O 限额按指定块设备计算。未填写的项目不设置限额。</InfoTip>
      </div>
      {caps.reason && <p className="warning">{caps.reason}</p>}
      {linux && caps.reason && <CgroupHelp/>}
      {recommendation && <p role="status">{recommendation.limits.memory_high!=null ?
        '已填入 AI 建议的内存软限额，核对后再应用。':'AI 未提供具体数值，请自行填写并核对。'}</p>}
      <form className="memory-settings" onSubmit={preview}>
        <LimitFields caps={caps} linux={linux} limits={{...managed?.limits,...recommendation?.limits}}/>
        <ErrorNotice error={invalid}/>
        <p className="memory-caution">内存硬限额可能触发 OOM，导致进程终止。</p>
        <div className="memory-inline">
          <button className="primary" disabled={busy||!(caps.cpu||caps.memory||caps.io)}>预览限额</button>
          <button type="button" disabled={busy||!managed} onClick={()=>{clearError();setPlan('clear')}}>清除限额</button>
        </div>
      </form>
      {result && <p role="status">{result}</p>}
      {plan && <Confirm title="确认资源限额" confirm={plan==='clear'?'确认清除':persist?'保存规则':'确认应用'} busy={busy}
        close={()=>setPlan(null)} onConfirm={()=>void run(async()=>{
          if (plan==='clear') await desktop('process_limit_clear',{key:target.key,confirmed:true})
          else if (persist) {
            const form = ruleForm.current!
            if (!form.reportValidity()) return
            await desktop('process_limit_rule_save',readRule(new FormData(form),plan))
          } else await desktop('process_limit_apply',{...plan,key:target.key,confirmed:true})
          setResult(plan==='clear'?'已清除限额':persist?'规则已保存':'限额已应用')
          setPlan(null)
        })}>
        <p>{target.name} · PID {target.key[0]} · 创建时间 {new Date(target.key[1]*1000).toLocaleString()}</p>
        <p>{caps.scope}</p>
        {plan==='clear' ? <p>清除后不再强制执行当前限额。仍匹配的持久化规则可能在下次刷新时重新应用。</p> : <>
          <LimitsSummary limits={plan}/>
          {linux && <label className="row"><input type="checkbox" checked={persist} onChange={event=>setPersist(event.target.checked)}/>保存为持久化规则</label>}
          {persist && <>
            <form className="row" ref={ruleForm} onSubmit={event=>event.preventDefault()}>
              <RuleFields rule={{name:target.name,value:target.name}}/>
            </form>
            <p>规则会在进程刷新时自动应用到所有匹配的进程，临时覆盖优先。</p>
          </>}
        </>}
        <ErrorNotice error={error}/>
      </Confirm>}
    </div>
  </DetailDrawer>
}
