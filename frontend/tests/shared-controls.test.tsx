// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { AdvancedOptions } from '../src/components/AdvancedOptions'
import { DetailDrawer } from '../src/components/DetailDrawer'
import { InfoTip } from '../src/components/InfoTip'
import { MetricCard } from '../src/components/MetricCard'
import { PathCopy } from '../src/components/PathCopy'
import { Sparkline } from '../src/components/Sparkline'
import { StatusBadge } from '../src/components/StatusBadge'
import { EmptyState } from '../src/components/EmptyState'

async function mounted(check:(host:HTMLElement,render:(node:ReactNode)=>Promise<void>)=>Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await check(host,async node=>act(async()=>root.render(node)))
  } finally {
    await act(async()=>root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
}

it('趋势图不跨缺测连线，孤立样本可见，空值不显示假零', async()=>{
  await mounted(async(host,render)=>{
    const chart = (values:(number|null)[])=><MetricCard label="I/O" value={<StatusBadge tone="info">只读</StatusBadge>}>
      <Sparkline values={values} label="读速率"/>
    </MetricCard>
    await render(chart([0,2,null,5,5,null,0]))
    const svg = host.querySelector('svg[role=img]')!
    expect(svg.getAttribute('aria-label')).toContain('读速率')
    expect(svg.querySelectorAll('polyline')).toHaveLength(2)
    expect(svg.querySelectorAll('circle')).toHaveLength(1)
    expect(host.innerHTML).not.toMatch(/NaN|Infinity/)
    await render(chart([null,Number.NaN,Number.POSITIVE_INFINITY]))
    expect(host.querySelector('polyline,circle')).toBeNull()
    expect(host.querySelector('[role=img]')?.getAttribute('aria-label')).toContain('暂无数据')
    await render(<EmptyState title="未授权">检查委派</EmptyState>)
    expect(host.textContent).toContain('检查委派')
  })
})

it('帮助可单击打开，Esc 只收起帮助，忙时抽屉不能关闭',async()=>{
  await mounted(async(host,render)=>{
    const close = vi.fn()
    const content = (busy:boolean)=><DetailDrawer title="设置" onClose={close} busy={busy}>
      <InfoTip label="压力说明">压力定义</InfoTip>
    </DetailDrawer>
    await render(content(true))
    const dialog = host.querySelector('dialog')!
    expect(dialog.open).toBe(true)
    expect(dialog.getAttribute('aria-label')).toBe('设置')
    await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="压力说明"]')!.click())
    expect(host.querySelector('[role=tooltip]')?.textContent).toBe('压力定义')
    await act(async()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',cancelable:true,bubbles:true}))})
    expect(host.querySelector('[role=tooltip]')).toBeNull()
    await act(async()=>{dialog.dispatchEvent(new Event('cancel',{cancelable:true}))})
    expect(close).not.toHaveBeenCalled()
    await render(content(false))
    await act(async()=>{dialog.dispatchEvent(new Event('cancel',{cancelable:true}))})
    expect(close).toHaveBeenCalledOnce()
  })
})

it('高级设置收起后保留已填参数，复制的是完整路径，权限受限时允许手动复制',async()=>{
  await mounted(async(host,render)=>{
    const path = '/tmp/完整 路径/一二三.txt'
    const copy = vi.spyOn(navigator.clipboard,'writeText').mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'))
    await render(<><AdvancedOptions title="设置" defaultOpen><input name="count"/></AdvancedOptions><PathCopy path={path}/></>)
    const details = host.querySelector('details')!
    const input = host.querySelector('input')!
    input.value = '3'
    expect(details.open).toBe(true)
    await act(async()=>{details.open=false})
    expect(host.querySelector('input')!.value).toBe('3')
    expect(host.querySelector('[title="'+path+'"]')).not.toBeNull()
    const button = host.querySelector<HTMLButtonElement>('[aria-label^="复制路径"]')!
    await act(async()=>button.click())
    expect(copy).toHaveBeenCalledWith(path)
    expect(host.textContent).toContain('已复制')
    await act(async()=>button.click())
    expect(host.textContent).toContain('手动复制')
    expect(host.textContent).toContain(path)
  })
})
