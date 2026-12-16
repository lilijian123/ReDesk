// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DesktopContext } from '../src/components/ui'
import { AppsPage } from '../src/pages/Apps'
import { DirectoryPanel } from '../src/pages/Directories'
import { desktop } from '../src/lib/tauri'

vi.mock('../src/lib/tauri',()=>({desktop:vi.fn(),errorMessage:String,pickFolder:vi.fn()}))

const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
let client: QueryClient
beforeEach(()=>{
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  // happy-dom has no layout. Give the real virtualized lists a visible viewport.
  vi.spyOn(HTMLElement.prototype,'clientHeight','get').mockReturnValue(320)
  document.body.append(host)
  root=createRoot(host)
  client=new QueryClient({defaultOptions:{queries:{retry:false}}})
})
afterEach(async()=>{
  await act(async()=>root.unmount())
  client.clear()
  host.remove()
  vi.mocked(desktop).mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
async function update(action:()=>void) {
  await act(async()=>action())
  await act(async()=>{await vi.advanceTimersByTimeAsync(10)})
}
function render(ui:ReactNode,state:object) {
  const value={boot:{platform:'Linux',app_sources:['APT']},state} as React.ContextType<typeof DesktopContext>
  return update(()=>root.render(<QueryClientProvider client={client}><DesktopContext.Provider value={value}>
    <MemoryRouter>{ui}</MemoryRouter>
  </DesktopContext.Provider></QueryClientProvider>))
}
const button=(label:string)=>[...host.querySelectorAll('button')].find(item=>item.textContent?.includes(label))!
const typeSearch=(value:string)=>update(()=>{
  const input=host.querySelector<HTMLInputElement>('input[type=search]')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value)
  input.dispatchEvent(new Event('input',{bubbles:true}))
})

it('配额只在打开详情时读取文件；区分超限、受限和未知，保留只读保护',async()=>{
  const quota={id:'a',path:'/data',bytes:1536,limit_bytes:1024,over_bytes:512,generation:1,
    status:'通知覆盖不完整；每 30 秒定时检查',monitoring:false,complete:false,errors:['/data/private: denied'],
    top_writers:[{key:[45,6],name:'worker',last_write_at:100,path_count:1}]}
  const pending={...quota,id:'b',path:'/data2',generation:0,busy:true,status:'正在建立基线',bytes:null,over_bytes:0,errors:[],top_writers:[]}
  const selected={name:'editor',key:[34,7],trace:{permission_denied:true}}
  const row={id:'x',path:'/data/private',bytes:100,risk:'high',reason:'受保护',readonly:true}
  vi.mocked(desktop).mockResolvedValueOnce({total:1,rows:[row]})
  await render(<DirectoryPanel mode="quota"/>,{directories:{roots:[quota,pending],vault:[]},memory:{selected}})
  expect(desktop).not.toHaveBeenCalled()
  expect(host.textContent).toContain('超限 512 B')
  expect(host.textContent).toContain('正在建立基线')
  expect(host.textContent).not.toContain('denied')
  expect(host.querySelectorAll('[role="meter"]')).toHaveLength(1)
  expect(host.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('100')
  expect(host.textContent).toContain('150%')
  await update(()=>button('查看详情').click())
  expect(desktop).toHaveBeenCalledWith('directory_rows',{id:'a',offset:0,limit:100})
  const drawer=host.querySelector('dialog')!
  expect(drawer.textContent).toContain('denied')
  expect(drawer.textContent).toContain('ptrace')
  expect(drawer.querySelector('a[href="/memory?pid=45&created=6"]')).not.toBeNull()
  expect(drawer.querySelector<HTMLInputElement>('input[type=checkbox]')?.disabled).toBe(true)
  expect(button('预览移入应用回收站').disabled).toBe(true)
})

it('回收站永久删除须核对路径和删除口令；取消不发起操作',async()=>{
  const item={id:'v',original:'/tmp/study',bytes:1024,status:'vaulted',source:'quota'}
  await render(<DirectoryPanel mode="vault"/>,{directories:{roots:[],vault:[item]},memory:{selected:null}})
  await update(()=>button('预览永久删除').click())
  const confirm=host.querySelector('dialog')!
  expect(confirm.textContent).toContain(item.original)
  expect(confirm.textContent).toContain('1 KiB')
  expect(confirm.textContent).toContain('无法恢复')
  expect(confirm.querySelector<HTMLButtonElement>('button.danger')?.disabled).toBe(true)
  await update(()=>button('取消').click())
  expect(desktop).not.toHaveBeenCalled()
})

it('模拟清除显示全部受影响包、授权和不完整清单；确认前不执行',async()=>{
  const app={id:'a',name:'alpha',source:'APT',config_only:true}
  const other={id:'b',name:'beta',source:'APT'}
  vi.mocked(desktop).mockResolvedValueOnce({rows:[app],total:1})
    .mockResolvedValueOnce({...app,dependencies:[],reverse_dependencies:[other],dependency_status:'known',uninstall_available:true})
    .mockResolvedValueOnce({token:'test',source:'APT',affected:[app,other],file_list_complete:false,
      changes:['Purg alpha','Purg beta'],notes:['维护脚本可能改变文件。'],permission:'APT 将请求管理员授权。'})
  await render(<AppsPage/>,{dependencies:{generation:1,busy:false}})
  await update(()=>button('alpha').click())
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="卸载方式"]')?.value).toBe('purge')
  expect(host.textContent).toContain('被依赖')
  await update(()=>button('模拟卸载').click())
  expect(desktop).toHaveBeenLastCalledWith('deps_preview',{ids:['a'],purge:true})
  const confirm=host.querySelector('dialog')!
  for(const term of ['不可撤销','清单可能不完整','管理员授权','维护脚本','alpha','beta']) expect(confirm.textContent).toContain(term)
  const execute=confirm.querySelector<HTMLButtonElement>('button.danger')!
  expect(execute.disabled).toBe(true)
  await update(()=>confirm.querySelector('input')!.click())
  expect(execute.disabled).toBe(false)
  await update(()=>button('取消').click())
  expect(desktop).toHaveBeenCalledTimes(3)
})

it('保护系统包，不提供可执行的模拟卸载入口',async()=>{
  const app={id:'base',name:'core-base',source:'APT',essential:true}
  vi.mocked(desktop).mockResolvedValueOnce({rows:[app],total:1})
    .mockResolvedValueOnce({...app,dependencies:[],reverse_dependencies:[],dependency_status:'known',uninstall_available:true})
  await render(<AppsPage/>,{dependencies:{generation:1,busy:false}})
  await update(()=>button('core-base').click())
  expect(host.textContent).toContain('受保护')
  expect(button('模拟卸载').disabled).toBe(true)
  expect(desktop).toHaveBeenCalledTimes(2)
})

it('模拟结果未覆盖所选包时，即使勾选核对也不允许卸载',async()=>{
  const app={id:'a',name:'alpha',source:'APT'}
  vi.mocked(desktop).mockResolvedValueOnce({rows:[app],total:1})
    .mockResolvedValueOnce({...app,dependencies:[],reverse_dependencies:[],dependency_status:'known',uninstall_available:true})
    .mockResolvedValueOnce({token:'preview',source:'APT',affected:[{id:'b',name:'beta'}]})
  await render(<AppsPage/>,{dependencies:{generation:1,busy:false}})
  await update(()=>button('alpha').click())
  await update(()=>button('模拟卸载').click())
  const dialog=host.querySelector('dialog')!
  expect(dialog.textContent).toContain('未能核对所选项目')
  await update(()=>dialog.querySelector('input')!.click())
  expect(dialog.querySelector<HTMLButtonElement>('button.danger')?.disabled).toBe(true)
  await update(()=>button('取消').click())
  expect(desktop).toHaveBeenCalledTimes(3)
})

it('便携应用提示整目录回收及未知依赖，取消不会移动文件',async()=>{
  const app={id:'portable',name:'portable-tool',source:'Portable',path:'/opt/portable',present:true}
  vi.mocked(desktop).mockResolvedValueOnce({rows:[app],total:1})
    .mockResolvedValueOnce({...app,dependencies:[],reverse_dependencies:[],dependency_status:'unknown',keep:true})
    .mockResolvedValueOnce({token:'preview',files:[{path:app.path,bytes:4096}]})
  await render(<AppsPage/>,{dependencies:{generation:1,busy:false}})
  await update(()=>button('portable-tool').click())
  expect(host.textContent).toContain('整目录回收')
  await update(()=>button('预览目录回收').click())
  expect(desktop).toHaveBeenLastCalledWith('portable_preview',{id:app.id})
  const dialog=host.querySelector('dialog')!
  for(const term of ['依赖关系未知','手动保留','个人数据','不会立即释放空间',app.path]) expect(dialog.textContent).toContain(term)
  expect(dialog.querySelector<HTMLButtonElement>('button.primary')?.disabled).toBe(true)
  await update(()=>[...dialog.querySelectorAll('button')].find(item=>item.textContent==='取消')!.click())
  expect(desktop).toHaveBeenCalledTimes(3)
})

it('空间突增只把追踪命中标为路径证据，已移除监测的路径不能回收',async()=>{
  const event={id:'e',root_id:'removed',path:'/data',started_at:10,ended_at:68,duration_seconds:58,growth_bytes:600*2**20,
    files:[{path:'/data/task.log',change:'new',growth_bytes:600*2**20,size_bytes:600*2**20,can_recycle:true}],
    suspects:[{key:[10,40],name:'writer',evidence:'trace',path_count:1,write_bytes:null},
      {key:[11,60],name:'other',evidence:'io',path_count:0,write_bytes:1000}]}
  vi.mocked(desktop).mockResolvedValueOnce({events:[event],error:''})
  await render(<DirectoryPanel mode="quota"/>,{directories:{roots:[],vault:[],growth_latest:event.id},memory:{selected:null}})
  expect(desktop).not.toHaveBeenCalled()
  await update(()=>button('空间突增时间线').click())
  expect(desktop).toHaveBeenCalledWith('directory_growth')
  await update(()=>host.querySelector('summary')!.click())
  expect(host.textContent).toContain('追踪命中 1 个增长文件')
  expect(host.textContent).toContain('仅同期写入')
  expect(host.querySelector('a[href="/memory?pid=10&created=40"]')).not.toBeNull()
  expect(button('预览回收临时文件').disabled).toBe(true)
  expect(desktop).toHaveBeenCalledTimes(1)
})

it('残留只默认选中高置信度项，人工核对项不能进入回收清单',async()=>{
  const token='residue'
  const items=['high','medium','low'].map((confidence,index)=>({id:String(index),confidence,path:'/tmp/'+confidence,bytes:1024}))
  vi.mocked(desktop).mockResolvedValueOnce({token,complete:false,notes:['无法核验部分文件'],items,
    review_only:[{confidence:'low',path:'/tmp/manual'}]})
  await render(<AppsPage/>,{dependencies:{generation:0,busy:false,result:{residues:{token}}}})
  expect([...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].map(input=>input.checked)).toEqual([true,false,false])
  await update(()=>button('预览残留回收').click())
  const dialog=host.querySelector('dialog')!
  expect(dialog.textContent).toContain('未能核验')
  expect(dialog.textContent).toContain('/tmp/high')
  expect(dialog.textContent).not.toMatch(/medium|low|manual/)
  expect(dialog.querySelector('button.primary')?.hasAttribute('disabled')).toBe(true)
  await update(()=>button('取消').click())
  expect(desktop).toHaveBeenCalledTimes(1)
})

it('应用扫描只在扫描完成后读取当前代次，保留不完整结果提示和路径',async()=>{
  const state={dependencies:{generation:0,busy:false},apps:{generation:1,busy:true,stage:'扫描中'}}
  await render(<AppsPage/>,state)
  await update(()=>button('应用扫描').click())
  expect(desktop).not.toHaveBeenCalled()
  vi.mocked(desktop).mockResolvedValueOnce({rows:[{id:'0',name:'Example',source:'APT',version:'1',publisher:'team',path:'/opt/example'}],total:1})
  await render(<AppsPage/>,{...state,apps:{generation:1,busy:false,stage:'部分结果',skipped:2,errors:['记录不可读']}})
  expect(desktop).toHaveBeenCalledWith('app_rows',{offset:0,limit:100,source:'',query:''})
  expect(host.textContent).toContain('跳过 2 项')
  expect(host.textContent).toContain('Example')
  expect(host.querySelector('button[aria-label="复制路径：/opt/example"]')).not.toBeNull()
})

it('软件包连续输入仅查询最终词，立即撤销旧选择并从第一页开始，Enter 可立即查询',async()=>{
  const app={id:'a',name:'alpha',source:'APT'}
  vi.mocked(desktop).mockResolvedValueOnce({rows:[{...app,name:'first'}],total:102})
    .mockResolvedValueOnce({rows:[app],total:102})
    .mockResolvedValueOnce({...app,dependencies:[],reverse_dependencies:[],dependency_status:'known',uninstall_available:true})
    .mockResolvedValueOnce({rows:[{...app,name:'beta'}],total:1})
    .mockResolvedValueOnce({rows:[],total:0})
  await render(<AppsPage/>,{dependencies:{generation:2,busy:false}})
  await update(()=>button('下一页').click())
  expect(desktop).toHaveBeenLastCalledWith('deps_rows',expect.objectContaining({offset:100}))
  await update(()=>button('alpha').click())
  expect(button('模拟卸载').disabled).toBe(false)
  await typeSearch('b')
  expect(button('模拟卸载')).toBeUndefined()
  expect(button('alpha')).toBeUndefined()
  await typeSearch('be')
  await typeSearch('beta')
  expect(desktop).toHaveBeenCalledTimes(3)
  await act(async()=>{await vi.advanceTimersByTimeAsync(160)})
  await update(()=>{})
  expect(desktop).toHaveBeenCalledTimes(4)
  expect(desktop).toHaveBeenLastCalledWith('deps_rows',expect.objectContaining({offset:0,query:'beta'}))
  expect(button('beta')).toBeDefined()
  await typeSearch('beta2')
  await update(()=>{host.querySelector('input[type=search]')!.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
  expect(desktop).toHaveBeenLastCalledWith('deps_rows',expect.objectContaining({query:'beta2'}))
  await act(async()=>{await vi.advanceTimersByTimeAsync(200)})
  expect(desktop).toHaveBeenCalledTimes(5)
})

it('应用查询避开输入法组词过程，清空时立即恢复原范围',async()=>{
  const state={dependencies:{generation:0,busy:false},apps:{generation:3,busy:false,stage:'完成'}}
  vi.mocked(desktop).mockResolvedValue({rows:[],total:0})
  await render(<AppsPage/>,state)
  await update(()=>button('应用扫描').click())
  const input=host.querySelector('input[type=search]')!
  await update(()=>{input.dispatchEvent(new Event('compositionstart',{bubbles:true}))})
  await typeSearch('wen')
  await act(async()=>{await vi.advanceTimersByTimeAsync(180)})
  expect(desktop).toHaveBeenCalledTimes(1)
  await typeSearch('文件')
  await update(()=>{input.dispatchEvent(new Event('compositionend',{bubbles:true}))})
  await act(async()=>{await vi.advanceTimersByTimeAsync(160)})
  await update(()=>{})
  expect(desktop).toHaveBeenCalledTimes(2)
  expect(desktop).toHaveBeenLastCalledWith('app_rows',expect.objectContaining({query:'文件'}))
  await typeSearch('')
  expect(desktop).toHaveBeenLastCalledWith('app_rows',expect.objectContaining({query:''}))
})

it('变化中的目录刷新后保留未变文件的选择；回收清单带上完整路径和风险',async()=>{
  const quota={id:'a',path:'/logs',bytes:100,limit_bytes:1024,over_bytes:0,status:'已检查',top_writers:[]}
  const state=(generation:number)=>({directories:{roots:[{...quota,generation}],vault:[]},memory:{selected:null}})
  const file={id:'x',path:'/logs/archive',bytes:100,risk:'medium',reason:'用途未知',readonly:false}
  const listing={total:1,rows:[file]}
  vi.mocked(desktop).mockResolvedValueOnce(listing).mockResolvedValueOnce(listing)
    .mockResolvedValueOnce({token:'preview',files:[file],notes:[{name:'archive',reason:'可能包含用户数据',risk:'medium'}]})
  await render(<DirectoryPanel mode="quota"/>,state(1))
  await update(()=>button('查看详情').click())
  await update(()=>host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  expect(button('预览移入应用回收站').disabled).toBe(false)
  await render(<DirectoryPanel mode="quota"/>,state(2))
  expect(button('预览移入应用回收站').disabled).toBe(false)
  await update(()=>button('预览移入应用回收站').click())
  expect(desktop).toHaveBeenLastCalledWith('vault_preview',{paths:[file.path],source:'quota'})
  const dialog=host.querySelector('dialog[aria-label="应用回收预览"]')!
  for(const term of [file.path,'可能包含用户数据','不会立即释放空间']) expect(dialog.textContent).toContain(term)
  expect(dialog.querySelector('button.primary')?.hasAttribute('disabled')).toBe(true)
  await update(()=>button('取消').click())
  expect(desktop).toHaveBeenCalledTimes(3)
  vi.mocked(desktop).mockResolvedValueOnce({total:1,rows:[{...file,risk:'high',readonly:true}]})
  await render(<DirectoryPanel mode="quota"/>,state(3))
  expect(host.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(false)
  expect(button('预览移入应用回收站').disabled).toBe(true)
})
