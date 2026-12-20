import type { AiAction, AiDiagnosis, AiFileSample, AiSample, DesktopState, FileRow, Group, Key, Point, Selected } from './contracts'
import { resources, resourceValue } from './aiTrend'
import { formatBytes } from './format'

export type ProcessSubject = Pick<Selected,'key'|'name'|'report'> & {kind:'process'; rss?:number|null; icon?:string}
export type AiSubject = ProcessSubject | {kind:'file'; item:FileRow|Group}
export const statuses = {stable:'运行平稳',observe:'建议观察',risk:'存在风险',high_risk:'高风险',insufficient:'样本不足'}
export const confidence = {low:'低',medium:'中',high:'高'}
export const trends = {stable:'趋稳',rising:'上升',falling:'回落',fluctuating:'波动',unknown:'暂不确定'}
export function sameProcess(a?:Key,b?:Key) {
  return !!a && !!b && a[0]===b[0] && a[1]===b[1]
}

export function duration(seconds:number) {
  return seconds>0 && seconds<0.1 ? '不足 0.1 秒' : Number(seconds.toFixed(1))+' 秒'
}

// Before requesting analysis, the selected-process view can already display its local samples.
export function localSample(process:ProcessSubject):AiSample|undefined {
  const report = process.report
  if (!report) {
    if (process.rss==null) return
    return {metrics:{rss:process.rss},sample_count:1,window_seconds:0,trends:{rss:[[0,process.rss]]}}
  }
  const rss = report.curves.rss ?? []
  const first = rss[0]?.[0] ?? 0
  const series = (key:string):Point[] => (report.curves[key]??[]).map(([t,v])=>[t-first,v])
  return {metrics:report.metrics,window_seconds:report.seconds??((rss.at(-1)?.[0]??first)-first),sample_count:report.samples??rss.length,
    trends:{rss:series('rss'),cpu_percent:series('cpu_percent'),read_bps:series('read_bps'),write_bps:series('write_bps')}}
}

export function fileInfo(item:FileRow|Group, snapshot:AiFileSample|undefined, home:string) {
  const file = 'path' in item
  const path = file ? item.path : ''
  const short = home && path.startsWith(home+'/') ? '~'+path.slice(home.length) : path
  const ext = file ? item.name.match(/\.([a-z0-9]{1,12})$/i)?.[1] : undefined
  const category = snapshot?.category || item.category
  const readOnly = snapshot?.read_only || (file && item.readonly)
  const risk = readOnly || item.risk==='high' ? 'high' : (snapshot?.risk ?? item.risk)
  return {
    name:item.name,bytes:snapshot?.total_bytes??item.bytes,
    subline:file ? short.slice(0,short.lastIndexOf('/')+1) : (snapshot?.file_count??item.count)+' 个文件 · 扫描分组',
    label:category==='ai'?'AI 模型资产':!file?'文件分组':'文件解读',
    type:file ? ext?.toUpperCase()??'无扩展名' : '分组',
    risk, riskLabel:risk==='high'?'高风险':risk==='medium'?'中风险':risk==='low'?'低风险':'待核实',
    reason:snapshot?.rule_reason||item.reason,keepOne:snapshot?.keep_one_copy??(!file && item.keep_one),
    complete:snapshot?.scan_complete,
  }
}
export type FileInfo = ReturnType<typeof fileInfo>

type Suggestion = AiDiagnosis['recommendations'][number]['action']
export type Choice = {action:Suggestion; label:string; detail:string; primary?:boolean; draft?:AiAction}

export function processChoices(process:ProcessSubject, diagnosis:AiDiagnosis|undefined, actions:AiAction[],
    control:DesktopState['control']|undefined, linux:boolean, sample?:AiSample):Choice[] {
  const recommendations = diagnosis?.recommendations??[]
  const status = diagnosis?.status
  const observe = recommendations.find(item=>item.action==='observe')
  const options:Choice[] = [{action:'observe',label:'继续观察',
    detail:observe?.reason || '返回进程监测，积累更多采样后再分析。'}]
  if (!linux || !control?.capabilities.memory || !diagnosis || status==='insufficient' || process.key[0]<=1) {
    options[0].primary = true
    return options
  }
  const guard = control.pressure_guard
  for (const rec of recommendations) {
    const {action,reason} = rec
    if (action!=='set_limit' && action!=='save_rule' && action!=='low_priority') continue
    const draft = actions.find(item=>sameProcess(item.key,process.key) && item.kind===(action==='set_limit'?'limit':action))
    if (!draft || options.some(item=>item.action===action)) continue
    if (draft.kind==='low_priority') {
      if (!guard || guard.diagnostics?.experiment.recording || /[\r\n]/.test(process.name) ||
        [...guard.config.allowlist,...guard.config.low_priority].includes(process.name.toLowerCase())) continue
      options.push({action,label:'设为低优先级',detail:reason,draft:{kind:'low_priority',key:process.key}})
    } else {
      const limit = draft.limits?.memory_high
      if (limit!=null && (!Number.isSafeInteger(limit) || limit<Math.max(16*1024**2,sample?.metrics.rss??0))) continue
      options.push({action,label:draft.kind==='limit'?'设置内存限额':'设置持久化规则',
        detail:limit ? '软限额 '+formatBytes(limit)+' · '+reason : reason,
        draft:{kind:draft.kind,key:process.key,limits:limit ? {memory_high:limit} : {}}})
    }
  }
  const primary = (status==='risk' || status==='high_risk') && recommendations.find(item=>item.priority==='primary')
  const preferred = primary && options.find(item=>item.action===primary.action)
  const first = preferred || options[0]
  return [{...first,primary:true},...options.filter(item=>item!==first)].slice(0,3)
}

export function reportText(name:string, key:Key|undefined, sample:AiSample|undefined, file:FileInfo|undefined,
    diagnosis:AiDiagnosis|undefined, fallback:string, choices:Choice[]) {
  const lines = [file?'AI 文件解读 · DeepSeek':'AI 资源诊断 · DeepSeek',name+(key?' · PID '+key[0]:'')]
  if (file) {
    lines.push(file.type+' · '+formatBytes(file.bytes)+' · '+file.riskLabel+(file.risk==='high'?'，仅查看':''))
    if (file.reason) lines.push('本地规则：'+file.reason)
  } else if (sample) {
    const values = resources(sample)
    lines.push('采样 '+duration(sample.window_seconds)+' · '+sample.sample_count+' 个样本',
      'RSS '+resourceValue('rss',values.rss.value)+' · CPU '+resourceValue('cpu',values.cpu.value)+' · 读取 '+resourceValue('io',sample.metrics.read_bps)+' · 写入 '+resourceValue('io',sample.metrics.write_bps))
  }
  if (diagnosis) {
    lines.push('',(file?'结论':statuses[diagnosis.status])+'：'+diagnosis.summary,
      (file?'文件用途':'进程行为')+'：'+diagnosis.behavior)
    if (diagnosis.findings.length) lines.push((file?'删除影响':'当前占用与近期变化')+'：'+diagnosis.findings.join('；'))
    const prediction = diagnosis.prediction
    if (!file && prediction) lines.push('未来 5 分钟趋势（置信度'+confidence[prediction.confidence]+'）：'+prediction.description)
  } else lines.push('',fallback)
  if (choices.length) lines.push('','推荐操作',...choices.map(choice=>choice.label+'：'+choice.detail))
  return [...lines,'','AI 分析仅供参考，未自动执行任何操作。'].join('\n')
}
