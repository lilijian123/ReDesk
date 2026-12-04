import { useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ErrorNotice, Panel, useDesktop, useOperation } from '../components/ui'
import { desktop } from '../lib/tauri'
import type { Boot, Calls } from '../lib/contracts'
import type { Theme } from '../lib/store'

export function SettingsPage() {
  const {boot,state:{demo}} = useDesktop()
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
    <Panel title="外观">
      <form className="row" onSubmit={(event)=>save(event,{theme},'外观已保存')}>
        <label>主题 <select value={theme} onChange={(event)=>setTheme(event.target.value as Theme)}>
          <option value="dark">深色</option><option value="light">浅色</option></select></label>
        <button className="primary" disabled={busy||theme===boot.theme}>保存外观</button>
      </form>
    </Panel>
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
    <Panel title="体验演示">
      {demo.path && <p className="muted">{demo.path}</p>}
      <button disabled={busy} onClick={()=>void run(async()=>{await desktop('demo',{enabled:!demo.running})})}>{demo.running?'停止演示':'启动体验演示'}</button>
    </Panel>
    <p role="status">{message}</p>
  </>
}
