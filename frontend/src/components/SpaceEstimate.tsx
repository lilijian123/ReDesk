import { formatBytes } from '../lib/format'

import type { ReclaimEstimate } from '../lib/contracts'

export function SpaceEstimate({logical, estimate}: {logical:number; estimate:ReclaimEstimate}) {
  const amount = estimate.possible_reclaim_bytes
  const partial = estimate.unverified_paths > 0 || estimate.uncertain_bytes > 0
  return <section aria-label="清理收益预估" className="stack">
    <dl className="row">
      <div className="panel"><dt>所选逻辑大小</dt><dd><strong>{formatBytes(logical)}</strong></dd></div>
      <div className="panel"><dt>同分区回收后</dt><dd><strong>0 B</strong></dd></div>
      <div className="panel"><dt>清空后可释放</dt><dd><strong>{partial && !amount?'无法完整估算':'约 '+formatBytes(amount)}</strong></dd></div>
    </dl>
    <p className="muted">不重复计算硬链接。文件仍被进程打开时，清空也可能不会立即释放。</p>
    {Boolean(estimate.remaining_links_bytes || estimate.uncertain_bytes || estimate.unverified_paths) && <details>
      <summary>查看未计入的空间</summary>
      {estimate.remaining_links_bytes>0 && <p>仍有未选中的硬链接：{formatBytes(estimate.remaining_links_bytes)}</p>}
      {estimate.uncertain_bytes>0 && <p>文件系统共享块等因素无法核验：{formatBytes(estimate.uncertain_bytes)}</p>}
      {estimate.unverified_paths>0 && <p>{estimate.unverified_paths} 项{estimate.truncated?'超出核验上限或已变化':'已变化或无法访问'}。</p>}
    </details>}
  </section>
}
