// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { DesktopContext } from '../src/components/ui'
import type { AiAction, Boot, DesktopState, GuardDiagnostics, Key, PressureGuardState, Selected } from '../src/lib/contracts'
import { desktop } from '../src/lib/tauri'
import { MemoryPage } from '../src/pages/Memory'

vi.mock('../src/lib/tauri',()=>({desktop:vi.fn(),errorMessage:String}))
vi.mock('../src/components/PerformanceChart',()=>({default:()=> <div aria-label="进程资源趋势"/>}))
vi.mock('../src/components/TraceTerminal',()=>({default:()=> <div aria-label="文件调用日志"/>}))

vi.mock('@tanstack/react-virtual',()=>({
  useVirtualizer:({count}:{count:number})=>({
    getTotalSize:()=>count*50,
    getVirtualItems:()=>Array.from({length:count},(_,index)=>({index,key:index,start:index*50,size:50})),
  }),
}))

const key:Key = [73,1797000000.37]
const subject:Selected = {
  key,name:'reader',rss:1024,details:{path:'/usr/bin/reader',parent_pid:7},
  report:{metrics:{rss:1024,cpu_percent:18,threads:5,read_bps:0,write_bps:null},
    curves:{rss:[[1,512],[2,1024]],cpu_percent:[[1,9],[2,18]],read_bps:[[1,0],[2,0]]},
    threads:[{tid:87,cpu_percent:2,user_seconds:3,system_seconds:1}],open_files:[{fd:7,path:'/tmp/input.log'}],mappings:[]},
}
function diagnostic():GuardDiagnostics {
  return {active:null,history:[],experiment:{seconds:30,recording:null,baseline:null,enabled:null,comparison:null,error:''}}
}
function systemState() {
  const guard:PressureGuardState = {config:{enabled:false,threshold:5,low_priority:['batch'],allowlist:['editor']},
    active:null,paused:false,message:'',events:[],diagnostics:diagnostic()}
  const memory:DesktopState['memory'] & {updated:number} = {updated:5,selected:null,total:102400,available:25600,percent:75,process_count:10,
    pressure:{memory:{some:1.25,full:0},io:{some:0.5,full:0},swap:{total_bytes:4096,used_bytes:1024},zram:{devices:0,capacity_bytes:0,logical_bytes:0,memory_bytes:0}}}
  return {memory,control:{capabilities:{cpu:true,memory:true,io:true,scope:'所选进程'},managed:[],pressure_guard:guard},ai:{busy:false}}
}
async function withMemory(test:(host:HTMLElement,state:ReturnType<typeof systemState>,render:(platform?:string)=>Promise<void>)=>Promise<void>, recommendation?:AiAction,search='') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
  vi.mocked(desktop).mockImplementation(async(action)=>{
    if (action==='process_rows') return {rows:[],total:0}
    if (action==='process_command_line') return 'reader --local'
    if (action==='process_select') return subject
    return null
  })
  const state = systemState()
  const render = async(platform='Linux')=>{
    const boot = {platform} as Boot
    await act(async()=>root.render(<QueryClientProvider client={client}>
      <DesktopContext.Provider value={{boot,state:state as unknown as DesktopState}}>
        <MemoryRouter initialEntries={[{pathname:'/memory',search,state:{recommendation}}]}><MemoryPage/></MemoryRouter>
      </DesktopContext.Provider>
    </QueryClientProvider>))
  }
  try { await test(host,state,render) } finally {
    await act(async()=>root.unmount())
    client.clear()
    host.remove()
    vi.mocked(desktop).mockReset()
    vi.unstubAllGlobals()
  }
}

function button(host:ParentNode,name:string) {
  const match = [...host.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')===name || node.textContent===name)
  if (!match) throw Error('未找到按钮：'+name)
  return match
}
async function click(host:ParentNode,name:string) { await act(async()=>button(host,name).click()) }

it('按完整进程身份跳转时不显示旧明细，避免误操作上一个进程', async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected=subject
    await render()
    expect(desktop).toHaveBeenCalledWith('process_select',{key:[73,1797000000.38]})
    expect(host.querySelector('.memory-selected')).toBeNull()
    expect(host.querySelector('[aria-label="结束进程"]')).toBeNull()
    state.memory.selected={...subject,key:[73,1797000000.38],name:'new-reader'}
    await render()
    expect(host.querySelector('.memory-selected')?.textContent).toContain('new-reader')
  },undefined,'?pid=73&created=1797000000.38')
})

it('即使旧快照匹配，建议也必须等进程重验成功才能预填',async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected=subject
    vi.mocked(desktop).mockImplementation(async(action)=>{
      if (action==='process_rows') return {rows:[],total:0}
      if (action==='process_select') throw Error('进程已退出')
      return null
    })
    await render()
    expect(desktop).toHaveBeenCalledWith('process_select',{key})
    expect(host.textContent).toContain('进程已退出')
    expect(host.querySelector('dialog[aria-label="设置限额"]')).toBeNull()
    expect(desktop).not.toHaveBeenCalledWith('process_limit_apply',expect.anything())
  },{kind:'limit',key,limits:{memory_high:201326592}},'?pid=73&created=1797000000.37')
})

it('未选进程的行内限额先核验并选中目标，再打开抽屉',async()=>{
  await withMemory(async(host,_,render)=>{
    vi.mocked(desktop).mockImplementation(async(action)=>{
      if (action==='process_rows') return {rows:[{...subject,id:key.join(':'),depth:0}],total:1}
      if (action==='process_icons') return {icons:{},pending:false}
      if (action==='process_select') return subject
      throw Error('不应自动执行限额操作')
    })
    await render()
    await act(async()=>{await vi.waitFor(()=>expect(host.querySelector('.memory-row-actions')).not.toBeNull())})
    await click(host,'设置限额 · reader · PID 73')
    expect(desktop).toHaveBeenCalledWith('process_select',{key})
    expect(host.querySelector('dialog[aria-label="设置限额"]')?.textContent).toContain('reader · PID 73')
    expect(desktop).not.toHaveBeenCalledWith('process_limit_apply',expect.anything())
  })
})

it('跨进程跳转须确认停止旧跟踪，取消后仍能查看原来的进程',async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected={...subject,trace:{active:true,events:[]}}
    await render()
    expect(desktop).not.toHaveBeenCalledWith('process_select',expect.anything())
    const dialog = host.querySelector('dialog[aria-label="切换跟踪目标"]')!
    expect(dialog.textContent).toContain('PID 85')
    await click(dialog,'取消')
    expect(host.querySelector('.memory-selected')?.textContent).toContain('reader')
    await click(host,'文件')
    await click(host,'停止跟踪')
    expect(desktop).toHaveBeenCalledWith('process_trace',{key,enabled:false})
    expect(desktop).not.toHaveBeenCalledWith('process_select',expect.anything())
  },undefined,'?pid=85&created=200')
})

it('切换有采集结果的进程时提交原身份，防止确认后覆盖其他进程',async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected={...subject,block_trace:{active:false,stopping:false,partial:false,count:3,devices:{},status:'已停止'}}
    await render()
    expect(desktop).not.toHaveBeenCalledWith('process_select',expect.anything())
    const dialog = host.querySelector('dialog[aria-label="切换跟踪目标"]')!
    await act(async()=>dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
    await click(dialog,'停止并切换')
    expect(desktop).toHaveBeenCalledWith('process_select',{key:[85,200],switch_from:key})
  },undefined,'?pid=85&created=200')
})

it('连续 5 秒没有新样本时标记采样延迟，后续恢复', async()=>{
  vi.useFakeTimers()
  try {
    await withMemory(async(host,state,render)=>{
      await render()
      await act(async()=>{await vi.advanceTimersByTimeAsync(5200)})
      expect(host.textContent).toContain('采样延迟')
      state.memory.updated++
      await render()
      expect(host.textContent).toContain('实时监测')
      expect(host.textContent).not.toContain('采样延迟')
    })
  } finally {vi.useRealTimers()}
})

it('未填限额、软硬限额倒置或 I/O 缺设备时不进入确认流程',async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected=subject
    await render()
    await click(host,'设置限额')
    const drawer = host.querySelector('dialog[aria-label="设置限额"]')!
    await click(drawer,'预览限额')
    expect(drawer.textContent).toContain('至少填写一项限额')
    drawer.querySelector<HTMLInputElement>('[name=high]')!.value='500'
    drawer.querySelector<HTMLInputElement>('[name=max]')!.value='100'
    await click(drawer,'预览限额')
    expect(drawer.textContent).toContain('内存软限额不能超过硬限额')
    drawer.querySelector<HTMLInputElement>('[name=high]')!.value=''
    drawer.querySelector<HTMLInputElement>('[name=read]')!.value='1'
    await click(drawer,'预览限额')
    expect(drawer.textContent).toContain('请填写设备')
    expect(drawer.querySelector('dialog')).toBeNull()
    expect(desktop).not.toHaveBeenCalledWith('process_limit_apply',expect.anything())
  })
})

it('总览展示真实用量与 PSI，同一采样不重复插点，缺数不误报正常',async()=>{
  await withMemory(async(host,state,render)=>{
    await render()
    expect(host.querySelectorAll('.rd-metric-card')).toHaveLength(4)
    expect(host.textContent).toContain('75.0%')
    expect(host.textContent).toContain('1.25%')
    expect(host.textContent).toContain('1 KiB')
    expect(host.querySelector('dialog,textarea')).toBeNull()
    await render()
    expect(host.querySelectorAll('.rd-sparkline polyline')).toHaveLength(0)
    state.memory.updated++
    state.memory.percent=81
    await render()
    expect(host.querySelectorAll('.rd-sparkline polyline')).toHaveLength(2)
    state.memory.pressure = null
    state.memory.updated++
    await render()
    expect(host.textContent).not.toContain('1.25%')
    expect(host.textContent).toContain('暂无指标')
    await render('Windows')
    expect(host.textContent).toContain('仅 Linux')
    expect(host.querySelector('[aria-label="护栏设置"]')).toBeNull()
  })
})

it('抽屉接收 AI 低优先级建议但只在用户保存时写入，实时刷新不丢编辑',async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected=subject
    await render()
    const dialog = host.querySelector('dialog[aria-label="护栏设置"]')!
    const names = dialog.querySelector<HTMLTextAreaElement>('[name=low_priority]')!
    expect(names.value).toBe('batch\nreader')
    expect(desktop).not.toHaveBeenCalledWith('pressure_guard_save',expect.anything())
    names.value='batch\nreader\nzip'
    state.memory.updated++
    await render()
    expect(names.value).toContain('zip')
    await click(dialog,'保存护栏策略')
    expect(desktop).toHaveBeenCalledWith('pressure_guard_save',{enabled:false,mode:'shadow',threshold:5,low_priority:['batch','reader','zip'],allowlist:['editor']})
  },{kind:'low_priority',key})
})

it('诊断独立成窗，记录前台必须带完整身份，结果区分停顿毫秒、百分点和反向变化',async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected=subject
    const experiment = state.control.pressure_guard.diagnostics!.experiment
    await render()
    await click(host,'护栏诊断')
    const dialog = host.querySelector('dialog[aria-label="护栏效果诊断"]')!
    expect(dialog.querySelectorAll('ol[aria-label="实验步骤"] li')).toHaveLength(3)
    expect(button(dialog,'记录实验（护栏开启）').disabled).toBe(true)
    await act(async()=>dialog.querySelector<HTMLInputElement>('input[type=checkbox][name=foreground]')!.click())
    await click(dialog,'记录对照（护栏关闭）')
    expect(desktop).toHaveBeenCalledWith('pressure_experiment_start',{phase:'baseline',foreground:key})
    const baseline = {started_at:1,duration_seconds:30,foreground:{key,path:'/group/reader'},foreground_psi:null,guard_high:0,
      system:{some_stall_us:2500,full_stall_us:200,some_avg10:2,full_avg10:1}}
    experiment.baseline=baseline
    state.control.pressure_guard.config.enabled=true
    await render()
    await click(dialog,'记录实验（护栏开启）')
    expect(desktop).toHaveBeenCalledWith('pressure_experiment_start',{phase:'enabled',foreground:undefined})
    experiment.enabled={...baseline,started_at:32,system:{some_stall_us:1500,full_stall_us:300,some_avg10:2.25,full_avg10:0.75}}
    experiment.comparison={system:{some_stall_us:1000,full_stall_us:-100,some_avg10:-0.25,full_avg10:0.25},foreground:null}
    await render()
    expect(dialog.querySelectorAll('.memory-compare-bar').length).toBeGreaterThanOrEqual(4)
    expect(dialog.textContent).toContain('2.50')
    expect(dialog.textContent).toContain('百分点')
    expect(dialog.textContent).toContain('-0.25')
    expect(dialog.textContent).toContain('仅能对比整机数据')
    expect(dialog.querySelector('[title="/group/reader"]')).not.toBeNull()
  })
})

it('进程资源分栏按需读取命令行，保留线程、文件、限额与终止风险确认',async()=>{
  await withMemory(async(host,state,render)=>{
    state.memory.selected=subject
    await render()
    expect(desktop).not.toHaveBeenCalledWith('process_command_line',expect.anything())
    expect(host.querySelectorAll('.memory-trend .rd-sparkline').length).toBeGreaterThanOrEqual(3)
    await click(host,'线程')
    expect(host.textContent).toContain('87')
    await click(host,'文件')
    expect(host.querySelector('[title="/tmp/input.log"]')).not.toBeNull()
    await click(host,'概览')
    const details = [...host.querySelectorAll('details')].find(node=>node.querySelector('summary')?.textContent==='进程信息')!
    await act(async()=>{details.open=true; details.dispatchEvent(new Event('toggle'))})
    expect(desktop).toHaveBeenCalledWith('process_command_line',{key})
    await click(host,'设置限额')
    const limits = host.querySelector('dialog[aria-label="设置限额"]')!
    limits.querySelector<HTMLInputElement>('[name=max]')!.value='128'
    await click(limits,'预览限额')
    const confirm = host.querySelector('dialog[aria-label="确认资源限额"]')!
    expect(confirm.textContent).toContain('OOM')
    expect(button(confirm,'确认应用').disabled).toBe(true)
    await click(confirm,'取消')
    await click(limits,'关闭')
    await click(host,'结束进程')
    const stop = host.querySelector('dialog[aria-label="结束进程（SIGTERM）"]')!
    expect(stop.textContent).toContain('未保存')
    expect(stop.textContent).toContain('PID 73')
    expect(button(stop,'确认发送 SIGTERM').disabled).toBe(true)
    expect(desktop).not.toHaveBeenCalledWith('process_stop',expect.anything())
  })
})

it('在 PSI 曲线上按时间标注演练事件，不把演练作为实际实验或接管',async()=>{
  await withMemory(async(host,state,render)=>{
    const guard=state.control.pressure_guard
    guard.config={...guard.config,mode:'shadow',enabled:true}
    guard.samples=[[100,3],[101,12],[108,null],[109,2]]
    const event = {key,name:'batch',kind:'temporary',mode:'shadow',high_bytes:1<<25,
      threshold:10,trigger_some:12,action:'apply',timestamp:101,reason:'内存 PSI 已达到阈值'} as const
    guard.events=[{...event,timestamp:109,action:'restore',duration_seconds:8},event]
    await render()
    await click(host,'护栏诊断')
    const dialog=host.querySelector('dialog[aria-label="护栏效果诊断"]')!
    const chart=dialog.querySelector('svg[aria-label="内存 PSI 与治理动作"]')!
    expect(chart.querySelectorAll('[data-mode="shadow"]')).toHaveLength(2)
    expect(chart.querySelectorAll('polyline')).toHaveLength(1)
    expect(dialog.textContent).toContain('演练恢复')
    expect(dialog.textContent).toContain('8.0 秒')
    expect(dialog.textContent).toContain('阈值 10%')
    expect(button(dialog,'记录实验（护栏开启）').disabled).toBe(true)
    expect(host.textContent).not.toContain('正在接管')
    guard.diagnostics=undefined // Fallback still exposes the measured series and event details.
    await render()
    expect(dialog.querySelector('svg[aria-label="内存 PSI 与治理动作"]')).not.toBeNull()
    expect(dialog.textContent).toContain('持续 8.0 秒')
    expect(dialog.textContent).toContain('实控对比不可用')
  })
})
