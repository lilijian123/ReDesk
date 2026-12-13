import { useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { formatBytes } from '../lib/format'
import { CopyCommand } from '../components/CopyCommand'
import { ErrorNotice, Panel, useDesktop, useOperation } from '../components/ui'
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

function SystemTools() {
  const tools = useQuery({queryKey:['system-tools'],queryFn:()=>desktop('system_tools'),retry:false,staleTime:30000})
  return <Panel title="系统能力自检">
    <p className="muted">这些工具均为可选项。已就绪仅表示通过工具检测，不代表已授权采集或当前内核支持该功能。</p>
    <button type="button" disabled={tools.isFetching} onClick={()=>void tools.refetch()}>重新检测</button>
    {tools.isFetching && <p role="status">正在检测可选工具…</p>}
    <ErrorNotice error={tools.error}/>
    {tools.data && <ul className="stack">
      {optionalTools.map(([name,pkg,use])=>{
        const status = tools.data?.[name]
        return <li key={name}>
          <strong>{name} · {status ? toolStates[status] : '未检测'}</strong> · {use}
          {status==='missing' && <div><CopyCommand command={'sudo apt install '+pkg}/></div>}
          {status==='unusable' && name==='perf' && <div>
            <p>需要与当前内核匹配的 perf；WSL 内核不一定有对应的 Ubuntu 软件包。</p>
            <CopyCommand command="uname -r; perf --version"/>
          </div>}
          {status==='unusable' && name==='blktrace' && <div><CopyCommand command="command -v blktrace blkparse"/></div>}
        </li>
      })}
    </ul>}
    <p className="muted">安装命令适用于 Debian / Ubuntu，不会自动执行。</p>
  </Panel>
}

function DemoPanel() {
  const {state} = useDesktop()
  const {demo} = state
  const scanning = Boolean(state.files?.workspaces.cleanup?.busy || state.files?.workspaces.cleanup?.duplicates.busy)
  const client = useQueryClient()
  const {busy,run,error} = useOperation()
  const status = demo.running?'运行中':demo.path?'已结束':'未启动'
  const action = busy ? (demo.running?'正在停止…':'正在启动…') : demo.running?'停止演示':'启动体验演示'
  return <Panel title="体验演示">
    <div className="row" aria-label="演示状态">
      <strong className={demo.running?'datum':''} role="status">{status}</strong>
      {typeof demo.log_bytes==='number' &&
        <span className="datum">演示日志 <strong>{formatBytes(demo.log_bytes)}</strong></span>}
    </div>
    <p className="muted">{scanning && !demo.running?'请先等当前扫描完成。':'演示会写入临时日志并扫描示例文件，最长运行 2 分钟。'}</p>
    <div className="row">
      <button type="button" className={demo.running?'':'primary'} disabled={busy || (scanning && !demo.running)}
        onClick={()=>void run(async()=>{
          const result = await desktop('demo',{enabled:!demo.running})
          client.setQueryData<DesktopState>(['desktop-state'],current=>current?{...current,demo:result}:current)
        })}>{action}</button>
      {demo.path && <Link className="diag-link" to="/files">查看扫描结果</Link>}
    </div>
    <ErrorNotice error={error}/>
  </Panel>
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
    <DemoPanel/>
    <Panel title="外观">
      <form className="row" onSubmit={(event)=>save(event,{theme},'外观已保存')}>
        <label>主题 <select value={theme} onChange={(event)=>setTheme(event.target.value as Theme)}>
          <option value="dark">深色</option><option value="light">浅色</option></select></label>
        <button className="primary" disabled={busy||theme===boot.theme}>保存外观</button>
      </form>
    </Panel>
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
