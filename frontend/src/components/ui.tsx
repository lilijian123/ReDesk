import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Boot, DesktopState, Fields, Page } from '../lib/contracts'
import { errorMessage } from '../lib/tauri'

// The shell provides boot data once. Live consumers subscribe only to the
// fields they display. An explicit snapshot is useful for static previews.
export const DesktopContext = createContext<{boot: Boot; state?: DesktopState} | null>(null)

export function useDesktopSelection<T>(select:(state:DesktopState)=>T) {
  const context = useContext(DesktopContext)
  const query = useQuery({queryKey:['desktop-state'], queryFn:skipToken, select})
  const state = context?.state ? select(context.state) : query.data
  if (!context || state===undefined) throw new Error('桌面状态尚未初始化')
  return {boot:context.boot, state}
}

export function useDesktop<K extends keyof DesktopState>(...keys:K[]) {
  return useDesktopSelection(state=>Object.fromEntries(keys.map(k=>[k,state[k]])) as Pick<DesktopState,K>)
}

export function useOperation() {
  const client = useQueryClient()
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(task: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await task()
      await client.invalidateQueries({queryKey:['desktop-feed']})
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return {busy, run, error, clearError: () => setError('')}
}

export function ErrorNotice({error}: {error?: unknown}) {
  return error ? <p role="alert" className="warning">{errorMessage(error)}</p> : null
}

export function Panel({title, children}: {title:string; children:ReactNode}) {
  return <section className="panel"><h2>{title}</h2>{children}</section>
}

export function Confirm({title, children, confirm, close, onConfirm, busy, required = true, confirmDisabled = false, danger = false}: {
  title:string; children:ReactNode; confirm:string; close:() => void; onConfirm:()=>void; busy:boolean; required?:boolean; confirmDisabled?:boolean; danger?:boolean
}) {
  const [checked, setChecked] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const element = dialog.current!
    element.showModal()
    return ()=>element.close()
  },[])
  return <dialog ref={dialog} aria-label={title} className="dialog" onCancel={(event)=>{event.preventDefault();if(!busy)close()}}>
    <h2>{title}</h2>{children}
    {required && <label className="row"><input type="checkbox" checked={checked} onChange={(event)=>setChecked(event.target.checked)}/>我已核对上述信息</label>}
    {busy && <p role="status">正在执行，请等待操作完成。</p>}
    <div className="row"><button onClick={close} disabled={busy}>取消</button><button className={danger ? "danger" : "primary"} onClick={onConfirm} disabled={busy || confirmDisabled || (required && !checked)}>{confirm}</button></div>
  </dialog>
}

export function VirtualRows<T>({rows, render, label, height = 340, rowHeight = 58, header, rowKey, className}: {
  rows: T[]; render:(row:T)=>ReactNode; label: string; height?:number; rowHeight?:number; header?:ReactNode; rowKey?:(row:T)=>string; className?:string
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const virtual = useVirtualizer({count:rows.length, getScrollElement:()=>scroll.current, estimateSize:()=>rowHeight,
    getItemKey:(index)=>rowKey ? rowKey(rows[index]) : index, overscan:6})
  return <div className={'scroll-frame virtual-frame'+(className?' '+className:'')}>
    {header && <div className="virtual-header">{header}</div>}
    <div ref={scroll} className="virtual" style={{height}} aria-label={label}>
      {!rows.length && <p className="muted">暂无结果</p>}
      <div style={{height:virtual.getTotalSize(), position:'relative'}}>
        {virtual.getVirtualItems().map((item) => <div key={item.key} className="virtual-row" style={{height:item.size,transform:'translateY('+item.start+'px)'}}>{render(rows[item.index])}</div>)}
      </div>
    </div>
  </div>
}

export function Pagination<T>({page, change, result}: {page:number; change:(page:number)=>void; result?:Page<T>}) {
  const pages = Math.max(1, Math.ceil((result?.total ?? 0)/100))
  return <div className="row"><button disabled={page===0} onClick={()=>change(page-1)}>上一页</button>
    <span className="muted">第 {page+1} / {pages} 页 · {result?.total ?? 0} 项</span>
    <button disabled={page+1>=pages} onClick={()=>change(page+1)}>下一页</button></div>
}

export function DataFields({rows, label}: {rows: Fields[]; label: string}) {
  return <VirtualRows rows={rows} label={label} render={(row)=>
    <div className="truncate" title={Object.entries(row).map(([key,value])=>key+' '+value).join(' · ')}>
      {Object.entries(row).filter(([,v])=>v!=null).map(([key,value])=><span key={key} className="datum">{key} <strong>{String(value)}</strong></span>)}
    </div>}/>
}
