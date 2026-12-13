import { flexRender, getCoreRowModel, useReactTable, type ColumnDef, type OnChangeFn, type SortingState } from '@tanstack/react-table'
import { FolderOpen, Play, Square } from 'lucide-react'
import type { ReactNode } from 'react'
import { formatBytes } from '../lib/format'

export function ScanSettings({roots, included, home, busy, running, stopping, scanEnabled = included.length>0, toggle, add, start, stop, children}: {
  roots: string[]; included: string[]; home: string; busy: boolean; running: boolean; stopping?: boolean; scanEnabled?: boolean
  toggle: (path: string) => void; add: () => void; start: () => void; stop: () => void; children?: ReactNode
}) {
  return <section className="scan-card scan-settings">
    <div className="scan-section-head"><h2>扫描配置</h2>
      <button disabled={busy || running} onClick={add}><FolderOpen size={15}/>添加文件夹</button>
    </div>
    <div className="scan-settings-body">
      <div className="scan-roots" aria-label="扫描位置">
        {roots.map((path)=><label key={path} title={path}>
          <input type="checkbox" checked={included.includes(path)} disabled={busy || running} onChange={()=>toggle(path)}/>
          <span className="scan-ellipsis">{path === home ? '主目录' : path}</span>
        </label>)}
      </div>
      <div className="scan-settings-actions">
        {children}
        {running ? <button onClick={stop} disabled={busy || stopping}><Square size={14}/>{stopping ? '正在停止…' : '取消扫描'}</button>
          : <button className="primary" onClick={start} disabled={busy || !scanEnabled}><Play size={14}/>开始扫描</button>}
      </div>
    </div>
  </section>
}

export function ScanProgress({status, stage, active, done, total, skipped, errors, message, incomplete}: {
  status: string; stage?: string; active: boolean; done: number; total?: number; skipped: number; errors: string[]; message?: string; incomplete?: boolean
}) {
  return <section className="scan-card scan-progress">
    <div className="scan-section-head"><h2>扫描进度</h2><span role="status">{message || status}</span></div>
    <progress aria-label="扫描进度" max={total || 1} value={active && !total ? undefined : total ? done : 0}/>
    <div className="scan-progress-info">
      {active && stage && <span>{stage}</span>}
      <span>已扫描 <strong>{done.toLocaleString()}</strong> 个文件</span>
      <span>跳过 <strong>{skipped.toLocaleString()}</strong> 项</span>
      {incomplete && <span className="scan-tag scan-medium">覆盖不完整</span>}
    </div>
    {!!errors.length && <details><summary>查看覆盖详情（{errors.length}）</summary>
      <ul>{errors.map((error, index)=><li key={index}>{error}</li>)}</ul>
    </details>}
  </section>
}

export function CleanupTable<T>({rows, columns, sorting, onSortingChange, empty}: {
  rows: T[]; columns: ColumnDef<T>[]; sorting?: SortingState; onSortingChange?: OnChangeFn<SortingState>; empty: string
}) {
  const table = useReactTable({data:rows, columns, getCoreRowModel:getCoreRowModel(), manualSorting:true,
    state:{sorting:sorting ?? []}, onSortingChange, enableSortingRemoval:false, enableMultiSort:false})
  return <div className="scroll-frame scan-table-frame">
    <div className="scan-table-scroll" role="region" aria-label="扫描结果表格" tabIndex={0}>
    <table className="scan-table">
      <thead>{table.getHeaderGroups().map((group)=><tr key={group.id}>{group.headers.map((header)=>{
        const direction = header.column.getIsSorted()
        const content = flexRender(header.column.columnDef.header, header.getContext())
        return <th key={header.id} scope="col" className={'scan-col-' + header.column.id}
          aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : undefined}>
          {onSortingChange && header.column.getCanSort() ? <button onClick={header.column.getToggleSortingHandler()}>
            {content} <span aria-hidden="true">{direction === 'asc' ? '↑' : direction === 'desc' ? '↓' : '↕'}</span>
          </button> : content}
        </th>
      })}</tr>)}</thead>
      <tbody>{table.getRowModel().rows.map((row)=><tr key={row.id}>{row.getVisibleCells().map((cell)=>
        <td key={cell.id} className={'scan-col-' + cell.column.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>)}</tr>)}</tbody>
    </table>
    {!rows.length && <div className="scan-empty">{empty}</div>}
    </div>
  </div>
}

export function ResultMetrics({count, bytes, children, label = '已选择'}: {count: number; bytes: number; children?: ReactNode; label?: string}) {
  return <div className="scan-summary">
    <div><span>{label}</span><strong>{count.toLocaleString()} 项</strong><span>空间占用</span><strong>{formatBytes(bytes)}</strong>{count>0 && <><span>立即释放</span><strong>0 B</strong></>}</div>
    <div>{children}</div>
  </div>
}
