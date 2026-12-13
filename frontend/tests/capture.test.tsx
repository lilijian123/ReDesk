// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DesktopContext } from '../src/components/ui'
import { desktop } from '../src/lib/tauri'
import { CapturePage } from '../src/pages/Capture'

vi.mock('../src/lib/tauri', () => ({desktop:vi.fn(), errorMessage:String}))
// happy-dom 没有真实图表宽高；这里只验证表单、桌面通信和操作提示。
vi.mock('recharts',()=>({
  ResponsiveContainer:()=>null, AreaChart:()=>null, CartesianGrid:()=>null,
  XAxis:()=>null, YAxis:()=>null, Tooltip:()=>null, Area:()=>null,
}))

const key = [73, 1797000000.37]
const directory = '/home/student'
const devices = ['/dev/sda']

// 在 act 内推进 React Query 的通知队列，避免异步刷新跨过表单操作。
const flushQueries = () => act(async()=>{await vi.advanceTimersByTimeAsync(10)})

async function withCapture(check:(host:HTMLElement)=>Promise<void>, sessionError = '') {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const client = new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const session = {id:'failed',status:'failed',devices,samples:[],read_count:0,write_count:0,
    export:{status:'idle',paths:[]},error:sessionError}
  const value = {boot:{long_trace_min_free_mib:2048},state:{memory:{selected:null},
    long_trace:{sessions:sessionError?[session]:[]}}} as unknown as React.ContextType<typeof DesktopContext>
  vi.mocked(desktop).mockImplementation(async action=>{
    if (action==='process_rows') return {rows:[{id:key.join(':'),key,name:'ollama'}],total:1}
    if (action==='long_trace_devices') return [{path:devices[0],label:'SSD',suggested:true}]
    if (action==='long_trace_output') return {directory,alternate:null}
    if (action==='long_trace_start') throw Error('未找到 blktrace，请安装 Ubuntu 的 blktrace 软件包')
    throw Error('Unexpected desktop action '+action)
  })
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><DesktopContext.Provider value={value}>
      <CapturePage/>
    </DesktopContext.Provider></QueryClientProvider>))
    await flushQueries()
    await flushQueries()
    expect(host.querySelector<HTMLButtonElement>('.capture-primary')?.disabled).toBe(false)
    await check(host)
  } finally {
    await act(async()=>root.unmount())
    client.clear()
    host.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.mocked(desktop).mockReset()
  }
}

it('列表选择保留完整创建时间，改输 PID 后不沿用旧身份，目录取自后端',async()=>{
  await withCapture(async host=>{
    const select = host.querySelector<HTMLSelectElement>('#capture-process')!
    const input = host.querySelector<HTMLInputElement>('input[aria-label="搜索进程名称或 PID"]')!
    const form = host.querySelector<HTMLFormElement>('#capture-config')!
    await act(async()=>{
      select.value = key.join(':')
      select.dispatchEvent(new Event('change',{bubbles:true}))
    })
    expect(desktop).toHaveBeenCalledWith('long_trace_devices',{key})
    await flushQueries()
    expect(host.querySelector<HTMLButtonElement>('.capture-primary')?.disabled).toBe(false)
    await act(async()=>form.requestSubmit())
    expect(desktop).toHaveBeenCalledWith('long_trace_start',expect.objectContaining({pid:key[0],created:key[1],devices,directory}))
    await act(async()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'84')
      input.dispatchEvent(new Event('input',{bubbles:true}))
    })
    await act(async()=>form.requestSubmit())
    expect(desktop).toHaveBeenLastCalledWith('long_trace_start',expect.objectContaining({pid:84,created:null,devices,directory}))
    expect(host.querySelector('code')?.textContent).toBe('sudo apt install blktrace')
  })
})

it('采集助手未授权时提示在启动终端临时授权，目录权限错误不引导提权',async()=>{
  await withCapture(async host=>{
    expect(host.querySelector('code')?.textContent).toBe('sudo -v')
    expect(host.textContent).toContain('同一终端以普通用户启动')
  }, '尚未授权块设备采集，请按 README 安装免密采集助手，或在启动终端执行 sudo -v')
  await withCapture(async host=>{
    expect(host.querySelector('code')).toBeNull()
  }, '目录 /home 无写入权限，请更换为个人目录或可写分区')
})
