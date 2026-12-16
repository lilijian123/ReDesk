// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { UnlinkedPage } from '../src/pages/Unlinked'
import { desktop } from '../src/lib/tauri'

vi.mock('../src/lib/tauri',()=>({desktop:vi.fn(),errorMessage:String}))

it('仅在主动检查时读取，按文件展示多个持有者并标明覆盖不全',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = ()=>host.querySelector<HTMLButtonElement>('button')!
  vi.mocked(desktop).mockResolvedValueOnce({
    scanned:12,skipped:3,limited:false,allocated:4096,
    files:[{id:'1:123',path:'/tmp/sample.log',logical:65536,allocated:4096,
      holders:[{pid:32,name:'writer',created:100.25,fds:2},{pid:45,name:'reader',created:null,fds:1}]}],
  }).mockResolvedValueOnce({scanned:10,skipped:0,limited:false,files:[],allocated:0})
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><MemoryRouter><UnlinkedPage/></MemoryRouter></QueryClientProvider>))
    expect(desktop).not.toHaveBeenCalled()
    async function scan() {
      await act(async()=>{
        button().click()
        await new Promise(resolve=>setTimeout(resolve,15))
      })
    }
    await scan()
    expect(desktop).toHaveBeenCalledWith('unlinked_files')
    expect(host.textContent).toContain('4 KiB')
    expect(host.textContent).toContain('64 KiB')
    expect(host.textContent).toContain('/tmp/sample.log')
    expect(host.textContent).toContain('覆盖不全')
    expect(host.querySelectorAll('.rd-metric-card')).toHaveLength(3)
    expect(host.textContent).not.toContain('共享块')
    const help = host.querySelector<HTMLButtonElement>('button[aria-label="估算占用说明"]')!
    await act(async()=>help.click())
    expect(document.body.textContent).toContain('共享块')
    expect(document.body.textContent).toContain('inode')
    expect(desktop).toHaveBeenCalledTimes(1)
    await act(async()=>help.click())
    expect(host.querySelectorAll('a')).toHaveLength(1)
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/memory?pid=32&created=100.25')
    expect(host.textContent).toContain('reader')
    await scan()
    expect(host.textContent).toContain('未发现')
    expect(host.textContent).not.toContain('sample.log')
    expect(desktop).toHaveBeenCalledTimes(2)
  } finally {
    await act(async()=>root.unmount())
    host.remove()
    client.clear()
    vi.unstubAllGlobals()
    vi.mocked(desktop).mockReset()
  }
})
