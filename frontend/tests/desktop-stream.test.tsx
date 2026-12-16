// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DesktopContext, useDesktop } from '../src/components/ui'
import type { Boot, DesktopState } from '../src/lib/contracts'
import { DesktopFeed, usePythonStream } from '../src/lib/usePythonStream'

const {handlers, invoke} = vi.hoisted(() => ({
  handlers:new Map<string,(event:{payload:unknown})=>void>(),invoke:vi.fn(),
}))
vi.mock('../src/lib/tauri',()=>({desktop:invoke}))
vi.mock('@tauri-apps/api/event',()=>({
  listen:async(name:string,callback:(event:{payload:unknown})=>void)=>{
    handlers.set(name,callback)
    return ()=>{ if (handlers.get(name)===callback) handlers.delete(name) }
  },
}))

it('10 次内存采样不重复渲染只读演示状态的界面',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host=document.body.appendChild(document.createElement('div'))
  const root=createRoot(host)
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  const boot={} as Boot
  const sample=(percent:number)=>({memory:{percent},demo:{running:false,log_bytes:0,path:''}} as DesktopState)
  invoke.mockImplementation(async()=>({revision:1,state:sample(0)}))
  let renders=0
  function Readout() {
    const {state:{demo}}=useDesktop('demo')
    renders++
    return <span>{demo.log_bytes}</span>
  }
  function Shell() {
    const {data}=usePythonStream()
    return data ? <DesktopContext.Provider value={{boot}}><Readout/></DesktopContext.Provider> : null
  }
  const settle=()=>new Promise<void>(resolve=>setTimeout(resolve,8))
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><Shell/></QueryClientProvider>))
    await act(settle)
    expect(host.textContent).toBe('0')
    const before=renders
    for(let i=1;i<=10;i++) {
      await act(async()=>{handlers.get('desktop-update')!({payload:{revision:i+1,changes:[[['memory','percent'],i]]}});await settle()})
    }
    expect(client.getQueryData<DesktopState>(['desktop-state'])?.memory.percent).toBe(10)
    expect(renders-before).toBe(0)
    await act(async()=>{handlers.get('desktop-update')!({payload:{revision:12,changes:[[['demo','log_bytes'],1024]]}});await settle()})
    expect(host.textContent).toBe('1024')
    expect(renders-before).toBe(1)
  } finally {
    await act(async()=>root.unmount())
    client.clear()
    vi.unstubAllGlobals()
    host.remove()
  }
})

it('按版本跳过旧帧，拒绝缺帧和无效路径，不提交半帧',async()=>{
  const client=new QueryClient()
  const feed=new DesktopFeed(client)
  const initial={memory:{percent:40}, long_trace:{sessions:[{id:'live',status:'running'}]}} as DesktopState
  const read=()=>client.getQueryData<DesktopState>(['desktop-state'])!
  expect(feed.accept({revision:7,state:initial})).toBe(true)
  expect(feed.accept({revision:8,changes:[[['memory','percent'],45],[['long_trace','sessions',3],null]]})).toBe(false)
  expect(read()).toBe(initial)
  expect(feed.accept({revision:9,changes:[[['memory','percent'],46]]})).toBe(false)
  expect(feed.accept({revision:8,changes:[[['long_trace','sessions',0,'status'],'stopped']]})).toBe(true)
  expect(read().memory).toBe(initial.memory)
  expect(read().long_trace.sessions[0].status).toBe('stopped')
  expect(initial.long_trace.sessions[0].status).toBe('running')
  expect(feed.accept({revision:7,state:initial})).toBe(true)
  expect(read().long_trace.sessions[0].status).toBe('stopped')
  invoke.mockResolvedValueOnce({revision:8})
  await feed.refresh()
  expect(invoke).toHaveBeenLastCalledWith('state_sync',{revision:8})
  expect(read().long_trace.sessions[0].status).toBe('stopped')
  client.clear()
})

it('旧宿主回到全量读，但不吞掉真实的连接错误', async()=>{
  const client=new QueryClient()
  const feed=new DesktopFeed(client)
  invoke.mockRejectedValueOnce(new Error('服务已退出'))
  await expect(feed.refresh()).rejects.toThrow('服务已退出')
  invoke.mockRejectedValueOnce(new Error('不支持的操作'))
    .mockResolvedValueOnce({memory:{percent:5}}).mockResolvedValueOnce({memory:{percent:6}})
  await feed.refresh()
  await feed.refresh()
  expect(invoke.mock.calls.slice(-2)).toEqual([['state'],['state']])
  expect(client.getQueryData<DesktopState>(['desktop-state'])?.memory.percent).toBe(6)
  client.clear()
})

it('恢复读取不能覆盖已经到达的更新帧',async()=>{
  const client=new QueryClient()
  const feed=new DesktopFeed(client)
  const state={memory:{percent:12}} as DesktopState
  feed.accept({revision:3,state})
  let resolve!:(value:unknown)=>void
  invoke.mockImplementationOnce(()=>new Promise(done=>{resolve=done}))
  const pending=feed.refresh()
  feed.accept({revision:4,changes:[[['memory','percent'],14]]})
  resolve({revision:0,state})
  await pending
  expect(client.getQueryData<DesktopState>(['desktop-state'])?.memory.percent).toBe(14)
  invoke.mockResolvedValueOnce({revision:0,state:{memory:{percent:18}}})
  await feed.refresh()
  expect(client.getQueryData<DesktopState>(['desktop-state'])?.memory.percent).toBe(18)
  expect(feed.accept({revision:5,state})).toBe(true)
  expect(client.getQueryData<DesktopState>(['desktop-state'])?.memory.percent).toBe(12)
  client.clear()
})
