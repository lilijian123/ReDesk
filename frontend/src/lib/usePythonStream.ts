import { useEffect } from 'react'
import { listen } from '@tauri-apps/api/event'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { desktop } from './tauri'
import type { DesktopState } from './contracts'

export function usePythonStream() {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: ['desktop-state'], queryFn: () => desktop('state'),
    refetchInterval: 5000,
  })
  useEffect(() => {
    let active = true
    const unsubscribe = listen<DesktopState>('python-state', ({payload}) => {
      if (active) client.setQueryData(['desktop-state'], payload)
    })
    void unsubscribe.catch(() => undefined)
    return () => { active = false; void unsubscribe.then((stop) => stop(), () => undefined) }
  }, [client])
  return query
}
