// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { AiPanel, AiRowButton } from '../src/components/AiPanel'
import { CopyCommand } from '../src/components/CopyCommand'
import { DesktopContext } from '../src/components/ui'
import type { AiRequest, Boot, DesktopState } from '../src/lib/contracts'
import { desktop } from '../src/lib/tauri'
import { CleanupTable } from '../src/pages/CleanupLayout'
import { SettingsPage } from '../src/pages/Settings'

vi.mock('../src/lib/tauri',()=>({desktop:vi.fn(),errorMessage:(error:Error|string)=>String(error instanceof Error?error.message:error)}))

async function withUi(test:(host:HTMLElement, render:(ui:React.ReactNode, boot?:Partial<Boot>, ai?:Partial<DesktopState['ai']>, demo?:DesktopState['demo'])=>Promise<void>)=>Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = async(ui:React.ReactNode, boot:Partial<Boot>={}, ai:Partial<DesktopState['ai']>={}, demo:DesktopState['demo']={running:false,path:'',log_bytes:null})=>{
    const value = {boot:{platform:'Linux',models:['deepseek-chat'],model:'deepseek-chat', ...boot},
      state:{demo,ai:{request:0, ...ai}}} as React.ContextType<typeof DesktopContext>
    await act(async()=>{
      root.render(<QueryClientProvider client={client}><DesktopContext.Provider value={value}><MemoryRouter>{ui}</MemoryRouter></DesktopContext.Provider></QueryClientProvider>)
    })
  }
  try { await test(host,render) } finally {
    await act(async()=>root.unmount())
    client.clear()
    host.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.mocked(desktop).mockReset()
  }
}

it('复制排查命令仅写入剪贴板，失败时仍能手动复制',async()=>{
  await withUi(async(host,render)=>{
    const write = vi.spyOn(navigator.clipboard,'writeText').mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('denied'))
    await render(<CopyCommand command="sudo -v"/>)
    const button = host.querySelector('button')!
    await act(async()=>button.click())
    expect(write).toHaveBeenCalledWith('sudo -v')
    expect(host.textContent).toContain('已复制')
    await act(async()=>button.click())
    expect(host.textContent).toContain('请手动复制')
    expect(host.querySelector('code')?.textContent).toBe('sudo -v')
    expect(desktop).not.toHaveBeenCalled()
  })
})

it('没有 Clipboard API 的桌面 WebView 可走内置复制命令',async()=>{
  await withUi(async(host,render)=>{
    vi.spyOn(navigator.clipboard,'writeText').mockRejectedValue(Error('unavailable'))
    const command = vi.fn().mockReturnValue(true)
    Object.defineProperty(document,'execCommand',{configurable:true,value:command})
    try {
      await render(<CopyCommand command="sudo -v"/>)
      const button = host.querySelector('button')!
      await act(async()=>button.click())
      expect(command).toHaveBeenCalledWith('copy')
      expect(host.textContent).toContain('已复制')
      expect(host.querySelector('textarea')).toBeNull()
      expect(document.activeElement).toBe(button)
    } finally {
      Reflect.deleteProperty(document,'execCommand')
    }
  })
})

it('设置页区分可选依赖已就绪、缺失、不可用',async()=>{
  await withUi(async(host,render)=>{
    vi.mocked(desktop).mockResolvedValue({blktrace:'missing',filefrag:'ready',perf:'unusable',fio:'ready','python3-apt':'missing'})
    await render(<SettingsPage/>)
    await act(async()=>{ await new Promise(resolve=>setTimeout(resolve,0)) })
    expect(desktop).toHaveBeenCalledWith('system_tools')
    expect(host.textContent).toMatch(/blktrace.*未安装/)
    expect(host.textContent).toMatch(/filefrag.*已就绪/)
    expect(host.textContent).toMatch(/perf.*已安装但不可用/)
    expect(host.textContent).toContain('sudo apt install python3-apt')
    const command = host.querySelector<HTMLButtonElement>('button[aria-label="复制命令：sudo apt install python3-apt"]')!
    const help = command.closest('details')!
    expect(help.open).toBe(false)
    await act(async()=>help.querySelector('summary')!.click())
    expect(help.open).toBe(true)
    expect(help.textContent).toContain('不会自动执行')
    const copy = vi.spyOn(navigator.clipboard,'writeText').mockResolvedValueOnce(undefined)
    await act(async()=>command.click())
    expect(copy).toHaveBeenCalledWith('sudo apt install python3-apt')
    expect(desktop).toHaveBeenCalledTimes(1)
  })
})

it('演示显示启动中、真实写入量、清理入口与停止反馈',async()=>{
  await withUi(async(host,render)=>{
    const boot = {platform:'Windows'}
    const demo = {running:true,path:'/tmp/demo-fixture',log_bytes:4096}
    let finish!:()=>void
    const waiting = new Promise<typeof demo>(resolve=>{finish=()=>resolve(demo)})
    vi.mocked(desktop).mockReturnValueOnce(waiting)
    const button = (name:string)=>[...host.querySelectorAll('button')].find(x=>x.textContent===name)!
    const card = ()=> host.querySelector('[aria-label="演示状态"]')!
    await render(<SettingsPage/>,boot)
    expect(card()?.textContent).toContain('未启动')
    await act(async()=>button('启动体验演示').click())
    expect(button('正在启动…').disabled).toBe(true)
    expect(desktop).toHaveBeenCalledWith('demo',{enabled:true})
    await act(async()=>finish())
    await render(<SettingsPage/>,boot,{},demo)
    expect(card().textContent).toContain('运行中')
    expect(card().textContent).toContain('4 KiB')
    expect(host.querySelector('a[href="/files"]')?.textContent).toContain('查看扫描结果')
    await render(<SettingsPage/>,boot,{},{...demo,log_bytes:8192})
    expect(card().textContent).toContain('8 KiB')
    const stopped = {...demo,running:false,log_bytes:8192}
    vi.mocked(desktop).mockResolvedValueOnce(stopped)
    await act(async()=>button('停止演示').click())
    expect(desktop).toHaveBeenLastCalledWith('demo',{enabled:false})
    await render(<SettingsPage/>,boot,{},stopped)
    expect(card().textContent).toContain('已结束')
  })
})

const aiRequests:AiRequest[] = [{mode:'cleanup',file:{workspace:'cleanup',id:'f'}},{mode:'process',key:[7,1]}]
it.each(aiRequests)('行内 $mode 缺密钥时不请求；超时提示可重试',async(request)=>{
  await withUi(async(host,render)=>{
    await render(<AiPanel input={request}/>,{has_key:false})
    expect(host.querySelector('[role=alert]')?.textContent).toContain('未配置')
    expect(host.querySelector('a[href="/settings"]')).not.toBeNull()
    expect(desktop).not.toHaveBeenCalled()

    vi.mocked(desktop).mockResolvedValue({request:4})
    await render(<AiPanel input={request}/>,{has_key:true},{request:4,error:'DeepSeek 请求超时，请检查网络后重试。'})
    expect(host.querySelector('[role=alert]')?.textContent).toContain('请求超时')
    const retry = [...host.querySelectorAll('button')].find(button=>button.textContent==='重试')!
    await act(async()=>retry.click())
    expect(desktop).toHaveBeenCalledTimes(2)
    expect(desktop).toHaveBeenLastCalledWith('ai',request)
  })
})

it('扫描卡片内的 AI 按钮将星形图标水平和垂直居中',async()=>{
  await withUi(async(host,render)=>{
    const cleanupStyles = readFileSync('src/pages/cleanup.css','utf8')
    await render(<section className="scan-card">
      <style>{cleanupStyles}</style>
      <CleanupTable rows={[{name:'test.log'}]} empty="无" columns={[{id:'actions',header:'AI',
        cell:({row})=><AiRowButton label="AI 解读文件" target={row.original.name}/>}]} />
    </section>)
    const style = getComputedStyle(host.querySelector('td.scan-col-actions button')!)
    expect(style.alignItems).toBe('center')
    expect(style.justifyContent).toBe('center')
  })
})

it('扫描结果的滚动区可聚焦，并给辅助技术标出区域名称',async()=>{
  await withUi(async(host,render)=>{
    await render(<CleanupTable rows={[{path:'/tmp/a'}]} columns={[{accessorKey:'path',header:'路径'}]} empty="无"/>)
    const region = host.querySelector<HTMLElement>('[role=region][aria-label="扫描结果表格"]')!
    expect(region.tabIndex).toBe(0)
    expect(region.querySelector('table')?.textContent).toContain('/tmp/a')
  })
})
