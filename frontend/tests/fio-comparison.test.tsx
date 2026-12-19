// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { parseFio, summarizeFio, compareFio, readFioFile, MAX_FIO_BYTES } from '../src/lib/fioComparison'
import { FioComparison } from '../src/components/FioComparison'

vi.mock('@tauri-apps/api/core',()=>({invoke:vi.fn()}))
const single = { 'fio version':'fio-3.36', 'global options':{direct:'1',filename:'/secret/weights',rw:'randrw',bs:'4k'},
  jobs:[{jobname:'private-experiment',error:0,'job options':{iodepth:'8',ioengine:'libaio'},read:{
    iops:120,bw:480,total_ios:120,runtime:1000,clat_ns:{N:120,percentile:{'95.000000':45000,'99.000000':90000}},
  }, write:{iops:40,bw:100,bw_bytes:163840,total_ios:40,runtime:1000,clat_us:{N:40,percentile:{'95.000000':80,'99.000000':100}}}}]}
const run=(obj:unknown, select?:number)=>summarizeFio(parseFio(JSON.stringify(obj)),select)
it('uses fio bw (1024 B/s), prefers bw_bytes, converts clat units, and mixes requests rather than bytes',()=>{
  const result=run(single)
  expect(result.read).toMatchObject({iops:120,bytesPerSecond:491520,p95Us:45,p99Us:90,ios:120})
  expect(result.write).toMatchObject({bytesPerSecond:163840,p95Us:80,p99Us:100})
  expect(result.readPercent).toBe(75)
  expect(result.settings).toMatchObject({rw:'randrw',bs:'4k',iodepth:'8'})
})
it('compares parameters and withholds full paths, unknown parameters and raw job names from archive',()=>{
  const b=structuredClone(single); b['global options'].bs='16k'
  const card=compareFio(run(single),run(b))
  expect(card.warnings.join(' ')).toMatch(/bs/)
  expect(JSON.stringify(card)).not.toMatch(/secret|private-experiment|filename/)
})
it('never averages per-job percentiles or sums rates across unknown windows; permits examining a single job',()=>{
  const multi={...single,jobs:[single.jobs[0],single.jobs[0]]}
  expect(run(multi).read).toMatchObject({iops:null,p99Us:null,ios:240})
  expect(run(multi,1).read.p99Us).toBe(90)
})
it('weights JSON+ completion bins by actual sample counts and rejects incomplete histograms',()=>{
  const one=(bins:Record<string,number>,ios:number)=>({read:{total_ios:ios,iops:ios,bw_bytes:ios*4096,clat_ns:{N:ios,bins}},write:{total_ios:0,iops:0,bw:0}})
  const base={...single,jobs:[one({'1000':98},98),one({'9000':2},2)]}
  expect(run(base).read).toMatchObject({p95Us:1,p99Us:9})
  expect(run({...base,jobs:[base.jobs[0],one({'9000':1},2)]}).read.p99Us).toBeNull()
})
it('distinguishes missing observations and zero; refuses unrelated, failed, mixed-only and malformed files',()=>{
  const limited={...single,jobs:[{read:{total_ios:1,iops:1,bw_bytes:2,lat_ns:{percentile:{'99.0':100}}},write:{total_ios:0,iops:0,bw:0}}]}
  expect(run(limited).read.p99Us).toBeNull()
  expect(run(limited).write.iops).toBe(0)
  for(const value of [{},{jobs:[]},{jobs:[{read:{garbage:1}}]},{jobs:[{mixed:{iops:10}}]},{jobs:[{...single.jobs[0],error:5}]}])
    expect(()=>run(value)).toThrow()
  expect(()=>parseFio('{')).toThrow(/JSON/)
})
it('rejects large files before reading',async()=>{
  const text=vi.fn(); await expect(readFioFile({size:MAX_FIO_BYTES+1,text} as unknown as File)).rejects.toThrow(/MiB/)
  expect(text).not.toHaveBeenCalled()
})
it('imports local reports, saves only on explicit request, handles cancellation and clears stale results after invalid input',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.mocked(invoke).mockResolvedValue(null)
  const host=document.body.appendChild(document.createElement('div')); const root=createRoot(host)
  try {
    await act(async()=>root.render(<FioComparison/>))
    const [a,b]=host.querySelectorAll('input[type=file]')
    const load=async(input:Element,contents:string)=>act(async()=>{
      Object.defineProperty(input,'files',{configurable:true,value:[new File([contents],'report.json')]})
      input.dispatchEvent(new Event('change',{bubbles:true}))
    })
    await load(a,JSON.stringify(single)); await load(b,JSON.stringify(single))
    expect(host.textContent).toContain('完成延迟 p99')
    expect(invoke).not.toHaveBeenCalled()
    const save=host.querySelector<HTMLButtonElement>('button[data-export]')!
    await act(async()=>save.click())
    expect(invoke).toHaveBeenCalledWith('export_fio_comparison',{contents:expect.stringContaining('redesk.fio-comparison.v1')})
    expect(host.textContent).toContain('已取消')
    await load(a,'{')
    expect(host.textContent).toContain('JSON')
    expect(host.querySelector('button[data-export]')).toBeNull()
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();vi.clearAllMocks()}
})
it('archives numerical differences, handles a zero baseline, and retains only safe effective replay settings',()=>{
  const a=run(single),newRead={...single.jobs[0].read,iops:180}
  const job={...single.jobs[0],read:newRead,'job options':{ioengine:'/private/plugin.so',bssplit:'4k/75:8k/25',read_iolog:'/private/replay'}}
  const b=run({...single,'global options':{...single['global options'],ioengine:'psync'},jobs:[job]})
  const card=compareFio(a,b)
  expect(card.changes.read.iops).toBe(50)
  expect(card.changes.readSharePoints).toBe(0)
  expect(compareFio({...a,read:{...a.read,iops:0}},b).changes.read.iops).toBeNull()
  expect(b.settings.ioengine).toBeUndefined()
  expect(b.settings).toMatchObject({bssplit:'4k/75:8k/25',trace_replay:'yes'})
  expect(JSON.stringify(card)).not.toContain('/private/')
})
it('reports read/write mix as unknown when a direction was not measured; never substitutes missing samples',()=>{
  const a=run({...single,jobs:[{read:{iops:30,total_ios:90,bw:1024}}]})
  expect(a.readPercent).toBeNull()
  expect(a.write.ios).toBeNull()
})
it('does not replace a newer report when an old read finishes late; propagates native save success and failure',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host=document.body.appendChild(document.createElement('div')); const root=createRoot(host)
  try {
    await act(async()=>root.render(<FioComparison/>))
    const [a,b]=host.querySelectorAll('input[type=file]')
    const select=(el:Element,f:File)=>act(async()=>{Object.defineProperty(el,'files',{configurable:true,value:[f]});el.dispatchEvent(new Event('change',{bubbles:true}))})
    const slow=new File([],'old.json'); let resolve!:(s:string)=>void
    Object.defineProperty(slow,'text',{value:()=>new Promise<string>(r=>{resolve=r})})
    await select(a,slow)
    await select(a,new File([JSON.stringify(single)],'fresh.json'));await select(b,new File([JSON.stringify(single)],'b.json'))
    await act(async()=>resolve('broken'))
    expect(host.textContent).toContain('fresh.json')
    const save=host.querySelector<HTMLButtonElement>('button[data-export]')!
    vi.mocked(invoke).mockResolvedValueOnce('/tmp/comparison.json').mockRejectedValueOnce(new Error('保存失败：只读目录'))
    await act(async()=>save.click());expect(host.textContent).toContain('已保存：/tmp/comparison.json')
    await act(async()=>save.click());expect(host.textContent).toContain('只读目录')
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();vi.clearAllMocks()}
})
