import { useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { ChevronRight, RefreshCw } from 'lucide-react'
import { InfoTip } from '../components/InfoTip'
import { StatusBadge } from '../components/StatusBadge'
import './cleanup-insights.css'
import { formatBytes } from '../lib/format'
import { CopyCommand } from '../components/CopyCommand'
import { ErrorNotice, Panel, useDesktop, useDesktopSelection, useOperation } from '../components/ui'
import { desktop } from '../lib/tauri'
import type { Boot, Calls, DesktopState } from '../lib/contracts'
import type { Theme } from '../lib/store'

const optionalTools = [
  ['blktrace','blktrace','块 I/O 采集（含 blkparse）'],
  ['filefrag','e2fsprogs','ext4 文件块映射'],
  ['perf','linux-tools-generic','进程树块 I/O 采集'],
  ['fio','fio','fio 配置校验与回放'],
  ['python3-apt','python3-apt','APT 依赖查询'],
] as const
const toolStates = {ready:'已就绪',missing:'未安装',unusable:'已安装但不可用'}

function ToolHelp({name,pkg,missing}: {name:typeof optionalTools[number][0];pkg:string;missing:boolean}) {
  const diagnostic = {
    blktrace:'command -v blktrace blkparse',
    filefrag:'command -v filefrag',
    perf:'uname -r; perf --version',
    fio:'fio --cmdhelp=rw',
    'python3-apt':"/usr/bin/python3 -I -c 'import apt'",
  }[name]
  return <div className="tool-help">
    <p>{missing?'Ubuntu 安装命令':'检查工具是否可用'}，仅供复制，不会自动执行。</p>
    {name==='perf' && <p>perf 需匹配当前内核，WSL 可能没有对应的 Ubuntu 软件包。</p>}
    <CopyCommand command={missing?'sudo apt install '+pkg:diagnostic}/>
  </div>
}

function SystemTools() {
  const tools = useQuery({queryKey:['system-tools'],queryFn:()=>desktop('system_tools'),retry:false,staleTime:30000})
  const ready = optionalTools.filter(([name])=>tools.data?.[name]==='ready').length
  return <Panel title="系统能力自检">
    <div className="row diag-actions">
      <div className="row">
        <span role="status">{tools.isFetching?'正在检测可选工具…':tools.data&&!tools.error
          ? '可选工具 · '+ready+' / '+optionalTools.length+' 已就绪' : '检测未完成'}</span>
        <InfoTip label="工具检测说明">这些工具均为可选项。已就绪只表示通过工具检测，不代表已授权采集或当前内核支持该功能。</InfoTip>
      </div>
      <button type="button" className="row" disabled={tools.isFetching} onClick={()=>void tools.refetch()}>
        <RefreshCw size={15} aria-hidden/>重新检测
      </button>
    </div>
    <ErrorNotice error={tools.error}/>
    {tools.data && !tools.error && <ul className="tool-checks" aria-label="可选工具">
      {optionalTools.map(([name,pkg,use])=>{
        const status = tools.data?.[name]
        const summary = <>
          <strong>{name}</strong><span className="muted">{use}</span>
          <StatusBadge tone={status==='ready'?'success':status==='unusable'?'danger':status?'warning':'neutral'}>
            {status ? toolStates[status] : '未检测'}
          </StatusBadge>
        </>
        return <li key={name}>{status==='missing'||status==='unusable' ? <details>
          <summary className="tool-check">
            {summary}<ChevronRight className="insight-chevron" size={16} aria-hidden/>
          </summary>
          <ToolHelp name={name} pkg={pkg} missing={status==='missing'}/>
        </details> : <div className="tool-check">{summary}</div>}</li>
      })}
    </ul>}
  </Panel>
}

function DemoPanel() {
  const {state:{demo,scanning}} = useDesktopSelection(state=>{
    const cleanup=state.files?.workspaces.cleanup
    return {demo:state.demo,scanning:Boolean(cleanup?.busy||cleanup?.duplicates.busy)}
  })
  const client = useQueryClient()
  const {busy,run,error} = useOperation()
  const status = demo.running?'运行中':demo.path?'已结束':'未启动'
  const action = busy ? (demo.running?'正在停止…':'正在启动…') : demo.running?'停止演示':'启动体验演示'
  return <section className="panel">
    <div className="row" aria-label="演示状态">
      <h2>体验演示</h2>
      <span role="status"><StatusBadge tone={demo.running?'success':'neutral'}>{status}</StatusBadge></span>
      {typeof demo.log_bytes==='number' &&
        <span className="datum">演示日志 <strong>{formatBytes(demo.log_bytes)}</strong></span>}
    </div>
    <p className="muted">{scanning && !demo.running?'请先等当前扫描完成。':'写入临时日志并扫描示例文件，最多 2 分钟。'}</p>
    <div className="row">
      <button type="button" className={demo.running?'':'primary'} disabled={busy || (scanning && !demo.running)}
        onClick={()=>void run(async()=>{
          const result = await desktop('demo',{enabled:!demo.running})
          client.setQueryData<DesktopState>(['desktop-state'],current=>current?{...current,demo:result}:current)
        })}>{action}</button>
      {demo.path && <Link className="diag-link" to="/files">查看扫描结果</Link>}
    </div>
    <ErrorNotice error={error}/>
  </section>
}

export function SettingsPage() {
  const {boot} = useDesktop()
  const client = useQueryClient()
  const {busy,run,error} = useOperation()
  const [theme,setTheme] = useState(boot.theme)
  const [model,setModel] = useState(boot.model)
  const [key,setKey] = useState('')
  const [message,setMessage] = useState('')

  function update(settings:Calls['settings_save'][1]) {
    client.setQueryData<Boot>(['bootstrap'],(current)=>({...(current??boot),...settings}))
  }
  function save(event:FormEvent<HTMLFormElement>, input:Calls['settings_save'][0], feedback:string) {
    event.preventDefault()
    void run(async()=>{
      update(await desktop('settings_save',input))
      if (input.key) setKey('')
      setMessage(feedback)
    })
  }
  async function clear() {
    update(await desktop('settings_clear_key'))
    setKey('')
    setMessage('API Key 已移除')
  }
  return <><h1>设置</h1><ErrorNotice error={error||boot.settings_error}/>
    <div className="settings-basics">
      <DemoPanel/>
      <Panel title="外观">
        <form className="row" onSubmit={(event)=>save(event,{theme},'外观已保存')}>
          <label>主题 <select value={theme} onChange={(event)=>setTheme(event.target.value as Theme)}>
            <option value="dark">深色</option><option value="light">浅色</option></select></label>
          <button className="primary" disabled={busy||theme===boot.theme}>保存外观</button>
        </form>
      </Panel>
    </div>
    {boot.platform==='Linux' && <SystemTools/>}
    {boot.platform==='Linux' && <Panel title="长时采集">
      <form className="row" onSubmit={(event)=>save(event,{
        long_trace_min_free_mib:Number(new FormData(event.currentTarget).get('min_free_mib')),
      },'采集预留空间已保存')}>
        <label>最低磁盘预留空间（MiB） <input name="min_free_mib" type="number" min="16" max={2**43-1}
          step="1" defaultValue={boot.long_trace_min_free_mib} required/></label>
        <button className="primary" disabled={busy}>保存采集设置</button>
      </form>
      <p className="muted">此值是新采集会话的最低预留空间，单次采集可以设得更高。</p>
    </Panel>}
    <Panel title="DeepSeek 模型">
      <form className="row" onSubmit={(event)=>save(event,{model},'模型已保存')}>
        <label>模型 <select value={model} onChange={(event)=>setModel(event.target.value)}>
          {boot.models.map((name)=><option key={name}>{name}</option>)}</select></label>
        <button className="primary" disabled={busy||model===boot.model}>保存模型</button>
      </form>
    </Panel>
    <Panel title="API Key">
      <form className="row" onSubmit={(event)=>save(event,{key},'API Key 已保存')}>
        <label>DeepSeek API Key <input type="password" value={key} autoComplete="new-password" spellCheck={false}
          onChange={(event)=>setKey(event.target.value)} onCopy={(event)=>event.preventDefault()}
          onCut={(event)=>event.preventDefault()} onDragStart={(event)=>event.preventDefault()}
          placeholder={boot.has_key?'已配置':'未配置'}/></label>
        <button className="primary" disabled={busy||!key.trim()}>保存 Key</button>
        <button type="button" disabled={busy||!boot.has_key} onClick={()=>void run(clear)}>移除已保存的 Key</button>
      </form>
    </Panel>
    <p role="status">{message}</p>
  </>
}
