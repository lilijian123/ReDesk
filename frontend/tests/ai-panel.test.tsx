// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AiDrawer } from '../src/components/AiPanel'
import { DesktopContext } from '../src/components/ui'
import type { AiDiagnosis, AiSample, Boot, DesktopState, FileRow, Key } from '../src/lib/contracts'
import { desktop } from '../src/lib/tauri'

vi.mock('../src/lib/tauri',()=>({desktop:vi.fn(),errorMessage:String}))

const key:Key = [48,108.25]
const process = {kind:'process' as const,key,name:'Reader',icon:'data:image/png;base64,AA=='}
const sample:AiSample = {
  captured_at:1000, sample_count:41, window_seconds:40, metrics:{rss:104857600,uss:null,cpu_percent:2.25,read_bps:0,write_bps:null,threads:8},
  trends:{rss:[[0,94371840],[40,104857600]],cpu_percent:[[0,null],[40,2.25]],read_bps:[[0,null],[40,0]],write_bps:[[0,null],[40,null]]},
}
const diagnosis:AiDiagnosis = {status:'risk',summary:'驻留内存增长，请检查负载。',behavior:'处理阅读任务。',findings:['观察到内存抬升。','CPU 平稳。','读取速率回落。'],
  prediction:{confidence:'low',trend:'rising',description:'尚不能判断长期趋势。'},
  recommendations:[{action:'set_limit',priority:'primary',reason:'仅调整软限额。'},{action:'low_priority',priority:'secondary',reason:'让护栏在压力升高时介入。'}]}
const file:FileRow = {id:'a',name:'model.gguf',bytes:1024,path:'/home/reader/models/model.gguf',category:'ai',risk:'high',readonly:true,group:'weights',reason:'模型文件仅查看'}
const fileInput = {mode:'cleanup' as const,file:{workspace:'large' as const,tool:'large' as const,scope:'',id:file.id,generation:8}}
const state = (ai:Partial<DesktopState['ai']>)=>({
  ai:{busy:false,request:4,text:'诊断摘要',target:'Reader',diagnosis,actions:[{kind:'limit',key,limits:{memory_high:201326592}},{kind:'low_priority',key}], ...ai},
  control:{capabilities:{memory:true},managed:[],pressure_guard:{config:{allowlist:[],low_priority:[]},events:[]}},
}) as unknown as DesktopState
const boot = {has_key:true, platform:'Linux', home:'/home/reader'} as Boot
let host:HTMLElement, root:ReturnType<typeof createRoot>, client:QueryClient
const close = vi.fn()
let location:ReturnType<typeof useLocation>
function Observer() { location = useLocation();return null }
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  client = new QueryClient({defaultOptions:{queries:{retry:false}}})
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  vi.mocked(desktop).mockResolvedValue({request:4,busy:true,snapshot:sample})
})
afterEach(async()=>{
  await act(async()=>root.unmount())
  host.remove();client.clear()
  vi.unstubAllGlobals();vi.restoreAllMocks();vi.mocked(desktop).mockReset();close.mockReset()
})
async function render(ui:React.ReactNode,ai:Partial<DesktopState['ai']>={}) {
  await act(async()=>root.render(<StrictMode><QueryClientProvider client={client}>
    <DesktopContext.Provider value={{boot,state:state(ai)}}><MemoryRouter><Observer/>{ui}</MemoryRouter></DesktopContext.Provider>
  </QueryClientProvider></StrictMode>))
}
const row = <AiDrawer input={{mode:'process',key}} subject={process} close={close}/>
const byName = (name:string)=>[...host.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')===name || node.textContent?.includes(name))!
const click = async(name:string)=>act(async()=>byName(name).click())

it('进程报告只请求一次，指标来自本地快照，按钮只导航至绑定目标的可编辑草稿',async()=>{
  await render(row)
  expect(desktop).toHaveBeenCalledTimes(1)
  expect(desktop).toHaveBeenCalledWith('ai',{mode:'process',key})
  const panel=host.querySelector('dialog[aria-label="AI 资源诊断"]')!
  expect(panel.textContent).toContain('PID 48')
  expect(panel.textContent).toContain('40 秒')
  expect(panel.textContent).toContain('存在风险')
  expect(panel.textContent).toContain('驻留内存增长')
  expect(panel.textContent).toContain('观察到内存抬升')
  expect(panel.textContent).toContain('读取速率回落')
  expect(panel.textContent).toContain('未来 5 分钟趋势')
  expect(panel.textContent).toContain('尚不能判断长期趋势')
  expect(panel.textContent).toContain('100 MiB')
  expect(panel.textContent).toContain('2.25%')
  expect(panel.querySelector('img')?.getAttribute('src')).toBe(process.icon)
  expect(byName('设置内存限额').textContent).toContain('推荐')
  await click('设置内存限额')
  expect(location.search).toBe('?pid=48&created=108.25')
  expect(location.state.recommendation).toEqual({kind:'limit',key,limits:{memory_high:201326592}})
  expect(desktop).toHaveBeenCalledTimes(1)
})

it('状态平稳时首选观察，身份不一致和非白名单动作不能进入操作列表',async()=>{
  await render(row,{diagnosis:{...diagnosis,status:'stable'},actions:[
    {kind:'limit',key:[48,108.26],limits:{memory_high:201326592}},{kind:'cleanup',path:'/tmp/not-target'} as never,
  ]})
  expect(byName('继续观察').textContent).toContain('推荐')
  expect(byName('设置内存限额')).toBeUndefined()
  expect(host.textContent).not.toContain('/tmp/not-target')
  await click('继续观察')
  expect(location.pathname).toBe('/memory')
  expect(location.state?.recommendation).toBeUndefined()
})

it('原始回答只渲染纯文本，保留完整报告供复制，绝不把内容转成操作',async()=>{
  const write = vi.spyOn(navigator.clipboard,'writeText').mockResolvedValue(undefined)
  const text = '<a href="javascript:void(0)">link</a>\n'+'普通文字。'.repeat(60)+'全文末尾'
  await render(row,{diagnosis:undefined,text})
  expect(host.querySelector('a')).toBeNull()
  expect(host.textContent).not.toContain('运行平稳')
  expect(byName('设置内存限额')).toBeUndefined()
  await click('展开详细分析')
  expect(host.textContent).toContain('全文末尾')
  await click('复制报告')
  expect(write).toHaveBeenCalledWith(expect.stringContaining('全文末尾'))
  expect(write).toHaveBeenCalledWith(expect.stringContaining('PID 48'))
  expect(write).toHaveBeenCalledWith(expect.stringContaining('100 MiB'))
})

it('详情入口等待选择分析或预测，发送身份校验键，刷新保持原模式；过期代次不能操作',async()=>{
  const detail = <AiDrawer subject={process} close={close}/>
  await render(detail)
  expect(desktop).not.toHaveBeenCalled()
  await click('趋势预测')
  expect(desktop).toHaveBeenCalledWith('ai',{mode:'predict',key})
  await click('重新分析')
  expect(desktop).toHaveBeenCalledTimes(2)
  expect(desktop).toHaveBeenLastCalledWith('ai',{mode:'predict',key})
  await render(detail,{request:6, text:'另一进程的机密'})
  expect(host.textContent).toContain('替换')
  expect(host.textContent).not.toContain('另一进程')
  expect(byName('设置内存限额')).toBeUndefined()
})

it('取消绑定当前请求；元数据按需读取且仅读取本代发送的内容',async()=>{
  await render(row,{busy:true,diagnosis:undefined,text:''})
  expect(desktop).toHaveBeenCalledTimes(1)
  const metadata = '{"process":{"pid":48},"note":"<b>'+'元数据'.repeat(5000)+'</b>"}'
  const details = '  第二段\n原文结尾  '
  vi.mocked(desktop).mockResolvedValueOnce({messages:[
    {role:'system',content:'不显示的系统指令'},
    {role:'user',content:metadata},{role:'user',content:details},
  ]})
  const field = ()=>host.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给 AI 的数据（只读）"]')
  expect(field()).toBeNull()
  await act(async()=>{
    const summary=[...host.querySelectorAll('summary')].find(s=>s.textContent?.includes('发送给 AI'))!
    summary.click()
    summary.parentElement!.dispatchEvent(new Event('toggle'))
  })
  expect(desktop).toHaveBeenLastCalledWith('ai_request',{request:4})
  await act(async()=>vi.waitFor(()=>expect(field()).not.toBeNull()))
  const preview = field()!
  expect(preview.readOnly).toBe(true)
  expect(preview.value).toBe(metadata+'\n'+details)
  expect(preview.querySelector('b')).toBeNull()
  preview.focus()
  expect(document.activeElement).toBe(preview)
  preview.select()
  expect(preview.selectionStart).toBe(0)
  expect(preview.selectionEnd).toBe(preview.value.length)
  await click('停止请求')
  expect(desktop).toHaveBeenLastCalledWith('ai_cancel',{request:4})
})

it.each(['打开所在目录','加入扫描排除列表'])('文件 %s 由本地决定，不能由模型传入路径，须二次确认',async(action)=>{
  const snapshot={kind:'file' as const, name:file.name, total_bytes:file.bytes, file_count:1, category:'ai', risk:'high',
    read_only:true,scan_complete:true,keep_one_copy:false,rule_reason:file.reason,examples:[{path:'~/models/model.gguf',bytes:1024}]}
  vi.mocked(desktop).mockResolvedValueOnce({request:4,busy:true,snapshot})
  await render(<AiDrawer input={fileInput} subject={{kind:'file',item:file}} close={close}/>,{
    diagnosis:{...diagnosis,status:'stable',behavior:'本地模型权重。',findings:['程序可能无法加载。'],recommendations:[]},
  })
  expect(host.textContent).toContain('高风险')
  expect(host.textContent).toContain('仅查看')
  expect(host.textContent).toContain('GGUF')
  expect(host.textContent).toContain('~/models/')
  expect(host.textContent).toContain('删除影响')
  expect(host.textContent).not.toContain('资源趋势')
  expect(byName('设置内存限额')).toBeUndefined()
  await click(action)
  expect(desktop).toHaveBeenCalledTimes(1)
  await click('取消')
  expect(desktop).toHaveBeenCalledTimes(1)
  await click(action)
  const reveal=action==='打开所在目录'
  vi.mocked(desktop).mockResolvedValueOnce(reveal?{path:'/home/reader/models'}:[file.path])
  await click(reveal?'确认打开':'确认排除')
  expect(desktop).toHaveBeenLastCalledWith(reveal?'file_reveal':'file_exclude',{...fileInput.file,confirmed:true})
  expect(desktop).not.toHaveBeenCalledWith('cleanup_execute',expect.anything())
  await render(<AiDrawer input={fileInput} subject={{kind:'file',item:file}} close={close}/>,{request:6})
  expect(byName('打开所在目录')).toBeUndefined()
})
