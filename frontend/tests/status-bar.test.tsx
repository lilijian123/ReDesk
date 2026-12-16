// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import { StatusBar } from '../src/components/StatusBar'

it('任务入口只展示运行状态，支持退出、恢复焦点和外部点击关闭',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host=document.body.appendChild(document.createElement('div'))
  const root=createRoot(host)
  const client=new QueryClient()
  client.setQueryData(['desktop-state'],{
    demo:{running:true,log_bytes:1024}, apps:{},dependencies:{},control:{},
    long_trace:{sessions:[{id:'trace',status:'running',bytes_written:256,export:{}}]},
    files:{workspaces:{}},directories:{vault:[]},python_environments:{},
  })
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}>
      <MemoryRouter><StatusBar/></MemoryRouter>
    </QueryClientProvider>))
    const button=host.querySelector<HTMLButtonElement>('.task-popover button')!
    expect(host.textContent).toContain('采集中')
    expect(host.textContent).not.toContain('已授权')
    expect(button.textContent).toContain('任务 2')
    await act(async()=>button.click())
    const link=host.querySelector<HTMLAnchorElement>('#task-list a')!
    expect(link.textContent).toBe('体验演示')
    link.focus()
    await act(async()=>link.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Escape'})))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(button)
    await act(async()=>button.click())
    await act(async()=>document.body.dispatchEvent(new Event('pointerdown',{bubbles:true})))
    expect(host.querySelector('#task-list')).toBeNull()
  } finally {
    await act(async()=>root.unmount())
    host.remove()
    client.clear()
    vi.unstubAllGlobals()
  }
})
