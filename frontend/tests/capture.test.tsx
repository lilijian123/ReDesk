// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { DesktopContext } from '../src/components/ui'
import type { LongTraceSession, Selected } from '../src/lib/contracts'
import { desktop } from '../src/lib/tauri'
import { BlockTrace } from '../src/pages/BlockTrace'
import { CapturePage } from '../src/pages/Capture'

vi.mock('@tauri-apps/api/core', () => ({invoke:vi.fn()}))
vi.mock('../src/lib/tauri',async importOriginal=>({
  ...await importOriginal<typeof import('../src/lib/tauri')>(), desktop:vi.fn(),
}))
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

async function withCapture(check:(host:HTMLElement)=>Promise<void>, override?:Partial<LongTraceSession>, short?:Selected, unreadable=0) {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const client = new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const session:LongTraceSession = {
    id:'stopped',status:'stopped',devices,directory,samples:[],read_count:2,write_count:1,
    started_at:100,ended_at:192,reason:'manual',pid:73,created:key[1],target_alive:false,
    options:{stop_on_close:false,stop_on_target_exit:true,min_free_bytes:2147483648},
    bytes_written:144,read_bytes:8192,write_bytes:4096,dropped:0,free_bytes:5368709120,
    raw_path:directory+'/capture.blktrace',error:null,
    export:{status:'idle',paths:[],processed_bytes:0,total_bytes:0,rows:0,path:null,error:null},...override,
  }
  const value = {boot:{long_trace_min_free_mib:2048},state:{memory:{selected:null},
    long_trace:{sessions:override?[session]:[],unreadable_sessions:unreadable,unreadable_files:['invalid.json']}}} as unknown as React.ContextType<typeof DesktopContext>
  vi.mocked(desktop).mockImplementation(async action=>{
    if (action==='process_rows') return {rows:[{id:key.join(':'),key,name:'ollama'}],total:1}
    if (action==='long_trace_devices') return [
      {path:devices[0],label:'SSD · 256G',size:'256G',roles:['system'],suggested:true},
      {path:'/dev/sdb',label:'SSD · 16G',size:'16G',roles:['swap'],suggested:false},
    ]
    if (action==='long_trace_output') return {directory,alternate:null}
    if (action==='long_trace_start') throw Error('未找到 blktrace，请安装 Ubuntu 的 blktrace 软件包')
    if (action==='long_trace_stop'||action==='block_trace') return null
    throw Error('Unexpected desktop action '+action)
  })
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><DesktopContext.Provider value={value}>
      {short ? <BlockTrace process={short}/> : <CapturePage/>}
    </DesktopContext.Provider></QueryClientProvider>))
    await flushQueries()
    await flushQueries()
    if (!short && session.status!=='running')
      expect(host.querySelector<HTMLButtonElement>('.capture-primary')?.disabled).toBe(false)
    await check(host)
  } finally {
    await act(async()=>root.unmount())
    client.clear()
    host.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.mocked(desktop).mockReset()
    vi.mocked(invoke).mockReset()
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
    expect(host.querySelector('.command-copy code')?.textContent).toBe('sudo -v')
    expect(host.textContent).toContain('同一终端以普通用户启动')
  }, {status:'failed',error:'尚未授权块设备采集，请按 README 安装免密采集助手，或在启动终端执行 sudo -v'})
  await withCapture(async host=>{
    expect(host.querySelector('.command-copy')).toBeNull()
  }, {status:'failed',error:'目录 /home 无写入权限，请更换为个人目录或可写分区'})
})

function button(host:HTMLElement,text:string) {
  const found = Array.from(host.querySelectorAll('button')).find(item=>item.textContent?.trim()===text)
  expect(found, text).toBeDefined()
  return found!
}

async function choose(field:HTMLSelectElement,value:string) {
  await act(async()=>{
    field.value=value
    field.dispatchEvent(new Event('change',{bubbles:true}))
  })
}

it('设备卡不会静默回退到推荐设备，收起高级设置后范围和停止条件仍然生效',async()=>{
  await withCapture(async host=>{
    const form = host.querySelector<HTMLFormElement>('#capture-config')!
    const scope = form.querySelector<HTMLSelectElement>('[aria-label="采集范围"]')
    expect(scope?.closest('details')?.open).toBe(false)
    expect(form.textContent).toContain('系统盘')
    expect(form.textContent).toContain('交换区')
    expect(form.textContent).toContain('其他进程')
    const device = (name:string)=>form.querySelector<HTMLInputElement>('input[value="'+name+'"]')!
    expect(device('/dev/sda').checked).toBe(true)
    await act(async()=>device('/dev/sda').click())
    expect(button(host,'开始采集').disabled).toBe(true)
    await choose(form.querySelector('#capture-process')!,key.join(':'))
    await flushQueries()
    expect(scope?.value).toBe('process')
    await act(async()=>device('/dev/sdb').click())
    await flushQueries()
    const settings=scope!.closest('details')!
    await act(async()=>{settings.open=true})
    await choose(scope!,'device')
    expect(form.querySelector<HTMLInputElement>('[name=stop_on_target_exit]')!.disabled).toBe(true)
    await act(async()=>form.querySelector<HTMLInputElement>('[name=stop_on_close]')!.click())
    form.querySelector<HTMLInputElement>('[name=buffer_kib]')!.value='128'
    await act(async()=>{settings.open=false})
    await act(async()=>form.requestSubmit())
    expect(desktop).toHaveBeenCalledWith('long_trace_start',{
      pid:null,created:null,devices:['/dev/sda','/dev/sdb'],directory,
      options:{stop_on_close:true,stop_on_target_exit:false,min_free_bytes:2147483648,buffer_kib:128,buffer_count:4},
    })
  })
})

it('TXT 只传会话 ID；展示保存结果和取消，不沿用上次路径',async()=>{
  await withCapture(async host=>{
    expect(host.querySelector('[aria-label="采集时长"]')?.textContent).toContain('00:01:32')
    expect(host.querySelector('[aria-label="读取请求"]')?.textContent).toContain('2')
    expect(host.textContent).toContain('本次采集的速率样本不足')
    vi.mocked(invoke).mockResolvedValueOnce({path:'/tmp/请求.txt',count:3}).mockResolvedValueOnce(null)
    await act(async()=>button(host,'导出 TXT').click())
    expect(invoke).toHaveBeenCalledWith('export_txt',{id:'stopped'})
    expect(host.querySelector('[title="/tmp/请求.txt"]')).toBeTruthy()
    await act(async()=>button(host,'导出 TXT').click())
    expect(host.querySelector('[title="/tmp/请求.txt"]')).toBeNull()
    expect(host.textContent).toContain('已取消')
  },{})
})

it('磁盘阈值和事件丢失不藏在详情内，有丢失时不能导出',async()=>{
  await withCapture(async host=>{
    const alerts=Array.from(host.querySelectorAll('[role=alert]')).filter(node=>!node.closest('details'))
    expect(alerts.map(node=>node.textContent).join(' ')).toMatch(/2 GiB/)
    expect(alerts.map(node=>node.textContent).join(' ')).toMatch(/丢失/)
    for (const name of ['导出 TXT','导出 MQSim','导出 fio 配置']) expect(button(host,name).disabled).toBe(true)
    expect(button(host,'打开原始目录').disabled).toBe(false)
  },{dropped:3,reason:'low_disk'})
})

it('重开页面后能看到当前设备并停止后台会话',async()=>{
  await withCapture(async host=>{
    expect(host.textContent).toContain('/dev/sdc')
    expect(button(host,'导出 TXT').disabled).toBe(true)
    await act(async()=>button(host,'停止采集').click())
    expect(desktop).toHaveBeenCalledWith('long_trace_stop',{id:'live'})
  },{status:'running',id:'live',ended_at:null,reason:null,devices:['/dev/sdc']})
})

it('短时追踪按模式切换帮助，整盘风险常驻，PID 模式支持自动推导设备',async()=>{
  const process:Selected={name:'ollama',key:[73,key[1]],rss:1024}
  await withCapture(async host=>{
    const help = ()=>host.querySelector<HTMLButtonElement>('[aria-label="当前追踪模式说明"]')!
    const mode = host.querySelector<HTMLSelectElement>('[aria-label="块 I/O 采集范围"]')!
    expect(host.textContent).not.toContain('block:block_rq_issue')
    await act(async()=>help().click())
    expect(host.querySelector('[role=tooltip]')?.textContent).toContain('block:block_rq_issue')
    await choose(mode,'device')
    expect(host.textContent).not.toContain('block:block_rq_issue')
    expect(host.textContent).toContain('其他进程')
    expect(button(host,'开始采集').disabled).toBe(true)
    await choose(mode,'pid-devices')
    await act(async()=>button(host,'开始采集').click())
    expect(desktop).toHaveBeenCalledWith('block_trace',{key,enabled:true,pid_devices:true,device_paths:[]})
  },undefined,process)
})

it('重开短时追踪时保留整盘范围和风险，停止不提交旧文件，数据不完整时禁用导出',async()=>{
  const block_trace = {
    active:true,stopping:false,partial:false,status:'采集中',count:0,devices:{},whole_device:true,
    path:'/tmp/data.bin',capture_devices:['/dev/sdc'],
  }
  const process:Selected={name:'ollama',key:[73,key[1]],rss:1024,block_trace}
  await withCapture(async host=>{
    const mode=host.querySelector<HTMLSelectElement>('[aria-label="块 I/O 采集范围"]')!
    expect(mode.value).toBe('device')
    expect(mode.disabled).toBe(true)
    expect(host.textContent).toContain('其他进程')
    expect(host.textContent).toContain('/tmp/data.bin')
    await act(async()=>button(host,'停止采集').click())
    expect(desktop).toHaveBeenCalledWith('block_trace',{key,enabled:false})
  },undefined,process)
  await withCapture(async host=>{
    expect(host.querySelector('[role=alert]')?.textContent).toContain('数据不完整')
    expect(button(host,'导出 MQSim .trace').disabled).toBe(true)
  },undefined,{...process,block_trace:{...block_trace,active:false,partial:true,status:'数据不完整',count:1,devices:{'8,32':1}}})
})

it('reports unreadable history without hiding healthy sessions',async()=>{
  await withCapture(async host=>{
    expect(host.textContent).toContain('2 条采集记录无法读取')
    expect(host.textContent).toContain('invalid.json')
    expect(host.querySelector('select[aria-label="采集会话"]')).not.toBeNull()
  }, {status:'stopped'}, undefined, 2)
})

it('旧采集只有单个 MQSim 路径时仍能打开采集页',async()=>{
  const legacy = {status:'done',path:directory+'/sda.trace',rows:3,processed_bytes:144,total_bytes:144,error:null}
  await withCapture(async host=>{
    expect(button(host,'打开 MQSim 目录')).toBeDefined()
    expect(host.textContent).toContain(directory+'/sda.trace')
  },{export:legacy as LongTraceSession['export']})
})
