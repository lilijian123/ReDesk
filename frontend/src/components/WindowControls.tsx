import { getCurrentWindow } from '@tauri-apps/api/window'
import { Minus, Square, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { errorMessage } from '../lib/tauri'

export function WindowControls({children,status}:{children:ReactNode;status:ReactNode}) {
  const window = getCurrentWindow()
  const [error,setError] = useState('')
  function run(action:()=>Promise<void>) {
    setError('')
    void action().catch((failure:unknown)=>setError(errorMessage(failure)))
  }
  return <header className="window-bar" aria-label="窗口控制">
    {children}
    <div className="window-title" data-tauri-drag-region/>
    {status}
    {error && <span role="alert">{error}</span>}
    <button type="button" aria-label="最小化" title="最小化" onClick={()=>run(()=>window.minimize())}><Minus size={16}/></button>
    <button type="button" aria-label="最大化或还原" title="最大化或还原" onClick={()=>run(()=>window.toggleMaximize())}><Square size={13}/></button>
    <button type="button" className="window-close" aria-label="关闭窗口" title="关闭窗口" onClick={()=>run(()=>window.close())}><X size={16}/></button>
  </header>
}
