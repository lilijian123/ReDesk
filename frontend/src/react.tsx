import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke, isTauri } from '@tauri-apps/api/core'

function App() {
  const [status, setStatus] = useState('正在连接桌面服务')
  useEffect(() => {
    if (!isTauri()) {
      setStatus('浏览器预览')
      return
    }
    void invoke<{ok: boolean}>('desktop_call', {action: 'bootstrap', payload: {}})
      .then(reply => setStatus(reply.ok ? 'Linux 桌面服务已连接' : '桌面服务连接失败'))
      .catch(() => setStatus('桌面服务连接失败'))
  }, [])
  return <main><h1>ReDesk</h1><p role="status">{status}</p></main>
}
createRoot(document.getElementById('root')!).render(<App/>)
