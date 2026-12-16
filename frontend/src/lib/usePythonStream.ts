import { useEffect, useRef } from 'react'
import { listen } from '@tauri-apps/api/event'
import { skipToken, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { desktop } from './tauri'
import type { DesktopState } from './contracts'

type Change = [(string|number)[], unknown]
type Frame = {revision:number; state?:DesktopState; changes?:Change[]}
const cacheKey = ['desktop-state']

function replace(value:unknown, [key,...rest]:(string|number)[], next:unknown):unknown {
  if (key===undefined) return next
  if (Array.isArray(value)) {
    if (typeof key!=='number' || !Number.isInteger(key) || key<0 || key>=value.length)
      throw new Error('无效的状态索引')
    const copy = value.slice()
    copy[key] = replace(copy[key],rest,next)
    return copy
  }
  if (!value || typeof value!=='object' || typeof key!=='string' || !Object.hasOwn(value,key))
    throw new Error('状态分支不存在')
  return {...value, [key]:replace((value as Record<string,unknown>)[key],rest,next)}
}

// Apply all changed sections together, preserving the identity of unrelated
// branches. Missing, malformed or reordered frames always recover by cursor.
export class DesktopFeed {
  private revision = 0
  private legacy = false
  constructor(private client:QueryClient) {}

  accept(frame:Frame):boolean {
    if (!frame || !Number.isSafeInteger(frame.revision) || frame.revision<0) return false
    if (frame.revision<this.revision) return true
    if (frame.state) {
      this.client.setQueryData(cacheKey,frame.state)
    } else {
      if (frame.revision===this.revision) return true
      if (frame.revision!==this.revision+1 || !frame.changes?.length) return false
      let next = this.client.getQueryData<DesktopState>(cacheKey)
      if (!next) return false
      try {
        for (const change of frame.changes) {
          if (!Array.isArray(change) || change.length!==2) return false
          const [path,value] = change
          if (!Array.isArray(path) || !path.length || path.length>5) return false
          next = replace(next,path,value) as DesktopState
        }
      } catch { return false }
      this.client.setQueryData(cacheKey,next)
    }
    this.revision = frame.revision
    return true
  }

  async refresh() {
    const cursor = this.revision || undefined
    let frame: Frame | undefined
    if (!this.legacy) {
      try {
        frame = await desktop('state_sync',{revision:cursor})
      } catch (error) {
        if (!(error instanceof Error) || error.message!=='不支持的操作') throw error
        this.legacy = true
      }
    }
    if (!frame) frame = {revision:0,state:await desktop('state')}
    // A zero revision is a direct read during startup or recovery.
    if (frame.revision===0 && cursor===this.revision && frame.state) this.revision=0
    if (!this.accept(frame)) throw new Error('桌面状态同步失败，正在重试')
    return true
  }
}

export function usePythonStream() {
  const client = useQueryClient()
  const feed = useRef<DesktopFeed|null>(null)
  if (feed.current===null) feed.current = new DesktopFeed(client)
  const source = feed.current
  const {error} = useQuery({
    queryKey:['desktop-feed'],queryFn:()=>source.refresh(),refetchInterval:5000,
  })
  const {data} = useQuery({queryKey:cacheKey,queryFn:skipToken,select:()=>true})
  useEffect(()=>{
    let active = true
    function sync() { if (active) void client.invalidateQueries({queryKey:['desktop-feed']}) }
    const subscriptions = [
      listen<Frame>('desktop-update',({payload})=>{
        if (active && !source.accept(payload)) sync()
      }),
      listen<DesktopState>('python-state',({payload})=>{
        if (active) source.accept({revision:0,state:payload})
      }),
    ]
    // Cover a sample delivered between the initial IPC call and registration.
    void Promise.all(subscriptions).then(sync,()=>undefined)
    return ()=>{
      active = false
      for (const subscription of subscriptions) void subscription.then(stop=>stop(),()=>undefined)
    }
  },[client,source])
  return {data,error}
}
