// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { DesktopContext } from '../src/components/ui'
import { desktop } from '../src/lib/tauri'
import { MemoryPage } from '../src/pages/Memory'

vi.mock('../src/lib/tauri', () => ({desktop:vi.fn(), errorMessage:String}))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({count,getItemKey,estimateSize}: {count:number; getItemKey:(index:number)=>string; estimateSize:()=>number}) => ({
    getTotalSize:()=>count*estimateSize(),
    getVirtualItems:()=>Array.from({length:count},(_,index)=>({index,key:getItemKey(index),start:index*estimateSize(),size:estimateSize()})),
  }),
}))

it('折叠时立即隐藏所有子孙进程，轮询后保持折叠，再次点击恢复', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const client = new QueryClient({defaultOptions:{queries:{retry:false,gcTime:Infinity}}})
  const data = {boot:{platform:'Linux'},state:{memory:{selected:null},control:{capabilities:{memory:false,reason:'未配置 REDESK_CGROUP_ROOT'},pressure_guard:null}}} as unknown as NonNullable<React.ContextType<typeof DesktopContext>>
  const parent = {id:'7:1',key:[7,1],name:'父进程',depth:0,has_children:true,ancestor_keys:[]}
  const child = {id:'8:2',key:[8,2],name:'子进程',depth:1,has_children:true,ancestor_keys:[[7,1]]}
  const grandchild = {id:'9:3',key:[9,3],name:'孙进程',depth:2,has_children:false,ancestor_keys:[[7,1],[8,2]]}
  const sibling = {id:'10:4',key:[10,4],name:'另一个进程',depth:0,has_children:false,ancestor_keys:[]}
  let rows = [parent,child,grandchild,sibling]
  vi.mocked(desktop).mockImplementation(async (action)=>{
    if (action==='process_rows') return {rows,total:rows.length}
    if (action==='process_icons') return {icons:{},pending:false}
    throw new Error('Unexpected desktop action '+action)
  })
  const toggle = ()=>host.querySelector<HTMLButtonElement>('.process-toggle')!
  const labels = ()=>Array.from(host.querySelectorAll('.process-label'),node=>node.textContent)
  const propagated = vi.fn()
  document.addEventListener('click',propagated)
  try {
    await act(async()=>{
      root.render(createElement(QueryClientProvider,{client},
        createElement(DesktopContext.Provider,{value:data},createElement(MemoryRouter,{},createElement(MemoryPage)))))
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async()=>{await vi.advanceTimersByTimeAsync(10)})
    expect(labels()).toEqual(['父进程','子进程','孙进程','另一个进程'])
    expect(host.textContent).toContain('排查 cgroup v2 委派')
    expect(host.querySelector('.command-copy code')?.textContent).toBe('stat -fc %T /sys/fs/cgroup; cat /proc/self/cgroup')

    await act(async()=>{toggle().click()})
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(labels()).toEqual(['父进程','另一个进程'])
    expect(propagated).not.toHaveBeenCalled()

    rows = [parent,child,{...grandchild,name:'刷新后的孙进程'},sibling]
    await act(async()=>{await vi.advanceTimersByTimeAsync(1100)})
    expect(vi.mocked(desktop).mock.calls.filter(([action])=>action==='process_rows').length).toBeGreaterThanOrEqual(3)
    expect(labels()).toEqual(['父进程','另一个进程'])
    expect(toggle().getAttribute('aria-expanded')).toBe('false')

    await act(async()=>{toggle().click();await vi.advanceTimersByTimeAsync(20)})
    await act(async()=>{await vi.advanceTimersByTimeAsync(20)})
    expect(labels()).toEqual(['父进程','子进程','刷新后的孙进程','另一个进程'])
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(vi.mocked(desktop).mock.calls.some(([action])=>action==='process_select')).toBe(false)
  } finally {
    document.removeEventListener('click',propagated)
    await act(async()=>{root.unmount()})
    client.clear()
    host.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
