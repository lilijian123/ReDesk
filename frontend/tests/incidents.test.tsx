// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { IncidentsPage } from '../src/pages/Incidents'
import type { ReplaySnapshot } from '../src/lib/contracts'
import { desktop } from '../src/lib/tauri'

vi.mock('../src/lib/tauri',()=>({desktop:vi.fn(),errorMessage:String}))
vi.mock('recharts',()=>({
  ResponsiveContainer:()=>null,LineChart:()=>null,Line:()=>null,ReferenceLine:()=>null,
  CartesianGrid:()=>null,Tooltip:()=>null,XAxis:()=>null,YAxis:()=>null,
}))

it('事件点展示压力与写入证据且区分追踪命中和同期写入',async()=>{
  const start = 1770000000
  const state:ReplaySnapshot = {supported:true,events:[{
    id:'event',kind:'directory',timestamp:start+1,pending:false,
    samples:[{timestamp:start,memory:3,io:null,writers:[]},{timestamp:start+1,memory:11,io:2,writers:[{
      pid:8,created:start-70,name:'同期任务',bytes:4096,
    }]}],
    growth:{id:'grow',path:'/tmp/demo',growth_bytes:536870912,suspects:[
      {key:[7,start-90],name:'路径证据',path_count:1,evidence:'trace',write_bytes:null},
      {key:[8,start-70],name:'同期任务',path_count:0,evidence:'io',write_bytes:4096},
    ]},
  }]}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.mocked(desktop).mockResolvedValue(state)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
  client.setQueryData(['incident-replay'],state)
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><MemoryRouter><IncidentsPage/></MemoryRouter></QueryClientProvider>))
    expect(host.querySelector<HTMLInputElement>('input[type=range]')?.value).toBe('1')
    expect(host.textContent).toContain('11.0%')
    expect(host.textContent).toContain('追踪命中 · 1 个文件')
    expect(host.textContent).toContain('仅同期写入')
    expect(host.querySelector('a[href^="/memory?pid=7"]')).not.toBeNull()
  } finally {
    await act(async()=>root.unmount());client.clear();host.remove();vi.unstubAllGlobals()
  }
})
