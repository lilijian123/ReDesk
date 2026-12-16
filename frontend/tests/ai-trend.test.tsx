// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AiResourceOverview } from '../src/components/AiTrendChart'
import type { Point } from '../src/lib/contracts'

type Props = ComponentProps<typeof AiResourceOverview>
const MiB = 1024 ** 2
const rss:Point[] = [1, 2, 3, 3, 4, 5].map((value,i)=>[i * 6, value * MiB])
const sample:Props['sample'] = {
  metrics:{rss:5 * MiB, cpu_percent:0.25, read_bps:1024, write_bps:2048, uss:2 * MiB, threads:26},
  trends:{rss, cpu_percent:[[0,null],[3,0],[30,0.25]], read_bps:[[0,0],[30,1024]], write_bps:[[0,0],[30,2048]]},
  sample_count:6, window_seconds:30, cgroup_v2:'/user.slice/worker.scope',
  system_pressure:{io:null,memory:{some:1.25,full:0},swap:null,zram:null},
}
let host:HTMLElement, root:ReturnType<typeof createRoot>
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async()=>{
  await act(async()=>root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
async function render(props:Partial<Props> = {}) {
  await act(async()=>root.render(<AiResourceOverview sample={sample} {...props}/>))
}
function get(selector:string) {
  const node = host.querySelector<HTMLElement>(selector)
  if (!node) throw Error('没有找到 '+selector)
  return node
}
const tabs = ()=>Array.from(host.querySelectorAll<HTMLButtonElement>('[role=tab]'))
const graph = ()=>get('[role=slider]')
const key = async(node:HTMLElement, key:string)=>act(async()=>{
  node.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key}))
})

it('卡片与详情读取本地快照，合计读写速率并标明 PSI 的系统范围',async()=>{
  await render()
  expect(host.querySelectorAll('.rd-sparkline')).toHaveLength(3)
  expect(get('[aria-label="内存 RSS"]').textContent).toContain('5 MiB')
  expect(get('[aria-label="CPU 利用率"]').textContent).toContain('0.25%')
  expect(get('[aria-label="磁盘 I/O"]').textContent).toContain('3 KiB/s')
  const details = get('details')
  expect(details.hasAttribute('open')).toBe(false)
  expect(get('summary').textContent).toBe('更多资源指标')
  await act(async()=>get('summary').click())
  expect(details.hasAttribute('open')).toBe(true)
  for (const text of ['私有内存 USS','2 MiB','线程数量','26','系统内存 PSI','1.25%','0.00%','系统 I/O PSI','—',
    '1 KiB/s','2 KiB/s','/user.slice/worker.scope']) expect(details.textContent).toContain(text)
})

it('零值照常显示，单项缺失不当成零，独立的 rss_recent 不替代本次采样',async()=>{
  await render({sample:{metrics:{rss:0,cpu_percent:0,read_bps:0,write_bps:null},
    trends:{rss_recent:rss,read_bps:[[0,0],[30,1]]},window_seconds:0,sample_count:1}})
  expect(get('[aria-label="内存 RSS"]').textContent).toContain('0 B')
  expect(get('[aria-label="CPU 利用率"]').textContent).toMatch(/0(\.00)?%/)
  expect(get('[aria-label="磁盘 I/O"]').textContent).toContain('—')
  expect(get('[role=tabpanel]').textContent).toContain('暂无')
  expect(host.textContent).not.toMatch(/5 MiB|NaN|Infinity|未限制/)
  expect(host.querySelector('[role=slider]')).toBeNull()
  await render({sample:{...sample,trends:{rss:[[0,0]]},window_seconds:0,sample_count:1}})
  expect(get('[role=tabpanel]').textContent).toContain('仅有 1 个有效样本')
  expect(host.querySelector('polyline')).toBeNull()
})

it('读写按时间而非下标相加，缺点断开，悬停和触摸均按真实时间定位',async()=>{
  await render({sample:{...sample,trends:{
    read_bps:[[0,1],[1,2],[5,10],[20,3],[30,4]],
    write_bps:[[0,10],[1,20],[10,100],[20,30],[30,40]],
  }}})
  await act(async()=>tabs()[2].click())
  expect(get('[role=tabpanel]').textContent).toContain('44 B/s')
  expect(host.querySelectorAll('[role=tabpanel] polyline')).toHaveLength(2)
  vi.spyOn(graph(),'getBoundingClientRect').mockReturnValue(new DOMRect(100,0,300,100))
  await act(async()=>{graph().dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerType:'mouse',clientX:110}))})
  expect(graph().getAttribute('aria-valuetext')).toContain('22 B/s')
  expect(get('[role=tabpanel]').textContent).toContain('1 秒')
  await act(async()=>{graph().dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'touch',clientX:200}))})
  expect(graph().getAttribute('aria-valuetext')).toContain('暂无数据')
  expect(get('[role=tabpanel]').textContent).toContain('10 秒')
  await act(async()=>{graph().dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'touch',clientX:300}))})
  expect(graph().getAttribute('aria-valuetext')).toContain('33 B/s')
})

it('支持键盘切换标签及逐点读数，切换短曲线后不会保留旧读数',async()=>{
  await render()
  expect(tabs().map(tab=>tab.textContent)).toEqual(['内存','CPU','I/O'])
  await key(graph(),'End')
  expect(graph().getAttribute('aria-valuetext')).toContain('5 MiB')
  await key(tabs()[0],'ArrowRight')
  expect(document.activeElement).toBe(tabs()[1])
  expect(tabs()[1].getAttribute('aria-selected')).toBe('true')
  expect(get('[role=tabpanel]').textContent).not.toContain('MiB')
  await key(graph(),'Home')
  expect(graph().getAttribute('aria-valuetext')).toContain('暂无数据')
  await key(graph(),'ArrowRight')
  expect(graph().getAttribute('aria-valuetext')).toMatch(/3 秒.*0(\.00)?%/)
  await key(graph(),'End')
  expect(graph().getAttribute('aria-valuetext')).toContain('0.25%')
  await key(tabs()[1],'Home')
  expect(tabs()[0].getAttribute('aria-selected')).toBe('true')
})

it('仅标注同一窗口的护栏时间和当前有效内存阈值，不把组限额当成 RSS',async()=>{
  const capturedAt = 1800000030
  const guardTimes = [capturedAt-31,capturedAt-15,capturedAt-15,capturedAt+1]
  await render({capturedAt,guardTimes,memoryHigh:4 * MiB,memoryMax:6 * MiB})
  const panel = get('[role=tabpanel]')
  for (const text of ['峰值','5 MiB','当前软限额','4 MiB','当前硬限额','6 MiB','护栏介入','cgroup','RSS'])
    expect(panel.textContent).toContain(text)
  expect(panel.querySelectorAll('.ai-trend-limit')).toHaveLength(2)
  expect(panel.querySelectorAll('.ai-trend-guard')).toHaveLength(1)
  expect(get('.ai-trend-guard').getAttribute('x1')).toBe('50')
  await act(async()=>tabs()[1].click())
  expect(get('[role=tabpanel]').textContent).not.toContain('软限额')
  await act(async()=>tabs()[0].click())
  await render({guardTimes,memoryHigh:0,memoryMax:null})
  expect(host.querySelector('.ai-trend-guard,.ai-trend-limit')).toBeNull()
})

it('仅高亮末段完整有效的持续增长，门槛与本地分析一致',async()=>{
  await render()
  expect(get('[role=tabpanel]').textContent).toContain('持续增长')
  expect(host.querySelector('.ai-trend-growth')).not.toBeNull()
  const cases:Point[][] = [
    rss.slice(1), rss.map(([x,y])=>[x * 0.9,y]), rss.map(([x,y])=>[x,y! / 8]),
    [1,2,1,3,4,5].map((y,i)=>[i*6,y*MiB]), [1,2,2,2,4,5].map((y,i)=>[i*6,y*MiB]),
    [[0,0],[6,null],...rss.slice(2)], [...rss,[36,null]],
  ]
  for (const points of cases) {
    await render({sample:{...sample,trends:{rss:points},sample_count:points.length}})
    expect(host.querySelector('.ai-trend-growth')).toBeNull()
  }
  await render({sample:{...sample,sample_count:90}})
  expect(host.querySelector('.ai-trend-growth')).toBeNull()
  expect(get('[role=tabpanel]').textContent).toContain('展示点峰值')
  await render({sample:{...sample,sample_count:7,window_seconds:36,
    trends:{rss:[[0,null],...rss.map(([x,y]):Point=>[x+6,y])]}}})
  expect(host.querySelector('.ai-trend-growth')).not.toBeNull()
})

it('早期峰值和末段增长独立标记，增长直到最后一个样本而非首次达到峰值',async()=>{
  const values = [9,null,1,2,3,4,5,5]
  const history:Point[] = values.map((value,i)=>[i*6,value===null ? null : value*MiB])
  await render({sample:{...sample,trends:{rss:history},window_seconds:42,sample_count:8}})
  expect(get('[role=tabpanel]').textContent).toContain('9 MiB')
  const region = get('.ai-trend-growth')
  expect(Number(region.getAttribute('x'))).toBeCloseTo(100*12/42)
  expect(Number(region.getAttribute('width'))).toBeCloseTo(100*30/42)
})

it('静止的零曲线仍可检查，图外限额不会压扁曲线，单样本时详情仍列当前设置',async()=>{
  const flat:Point[] = [[0,0],[5,0],[10,0]]
  const data = {...sample,metrics:{rss:0,cpu_percent:0},trends:{rss:flat,cpu_percent:flat},sample_count:3,window_seconds:10}
  await render({sample:data,memoryHigh:MiB})
  expect(get('[role=tabpanel]').textContent).toContain('图上方')
  expect(get('[role=tabpanel] polyline').getAttribute('points')).not.toMatch(/NaN|Infinity/)
  await act(async()=>tabs()[1].click())
  expect(new Set([...host.querySelectorAll('.ai-trend-y span')].map(node=>node.textContent)).size).toBe(3)
  await act(async()=>tabs()[0].click())
  await render({sample:{...data,trends:{rss:[[0,0]]},sample_count:1,window_seconds:0},memoryHigh:MiB,memoryMax:5*MiB})
  expect(get('details').textContent).toContain('当前软限额')
  expect(get('details').textContent).toContain('5 MiB')
})

it('GiB 附近的细小变动保持刻度可辨；只有快照时间也可正确标出护栏',async()=>{
  const one = 1024 * MiB
  await render({sample:{...sample,captured_at:330,sample_count:3,
    trends:{rss:[[0,one],[15,one+MiB],[30,one]]}},guardTimes:[300,315,330]})
  const labels = [...host.querySelectorAll('.ai-trend-y span')].map(node=>node.textContent)
  expect(new Set(labels).size).toBe(3)
  expect([...host.querySelectorAll('.ai-trend-guard')].map(line=>line.getAttribute('x1'))).toEqual(['0','50','100'])
  await key(graph(),'Home')
  await key(graph(),'ArrowRight')
  const middle = graph().getAttribute('aria-valuetext')!.split(' · ').at(-1)
  await key(graph(),'End')
  expect(graph().getAttribute('aria-valuetext')!.split(' · ').at(-1)).not.toBe(middle)
})
