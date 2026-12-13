// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { SpaceEstimate } from '../src/components/SpaceEstimate'

it('分开显示逻辑大小、同盘立即释放和未知收益',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async()=>root.render(<MemoryRouter><SpaceEstimate logical={1048576} estimate={{
      allocated_bytes:8192,possible_reclaim_bytes:0,remaining_links_bytes:4096,
      uncertain_bytes:4096,unverified_paths:2,truncated:true
    }}/></MemoryRouter>))
    expect(host.textContent).toContain('所选逻辑大小1 MiB')
    expect(host.textContent).toContain('同分区回收后0 B')
    expect(host.textContent).toContain('无法完整估算')
    expect(host.textContent).toContain('仍有未选中的硬链接')
    expect(host.textContent).toContain('2 项超出核验上限或已变化')
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/files/unlinked')
  } finally {
    await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals()
  }
})
