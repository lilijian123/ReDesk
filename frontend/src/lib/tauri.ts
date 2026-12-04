import { invoke, isTauri } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import type { Key, Reply, Transport } from './contracts'
import { createMock } from './mock'

export type { LimitRule, LimitRuleDraft, ProcessLimits } from './contracts'

export function unwrap<T>(reply: Reply<T>): T {
  if (!reply || typeof reply.ok !== 'boolean') throw new Error('无效的桌面服务响应')
  if (!reply.ok) throw new Error(reply.error)
  return reply.data
}

export function errorMessage(error: unknown) {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : '桌面操作未完成'
}

const mock = createMock()
export const desktop: Transport = async (action, ...args) => {
  try {
    if (!isTauri()) return await mock(action, ...args)
    return unwrap(await invoke('desktop_call', {action, payload: args[0] ?? {}}))
  } catch (error) {
    throw new Error(errorMessage(error))
  }
}

export async function pickFolder() {
  if (!isTauri()) return '/home/demo/Downloads'
  return open({directory: true, multiple: false})
}

export async function pickTraceFile() {
  if (!isTauri()) return '/home/demo/Downloads/sample.log'
  return open({directory: false, multiple: false})
}

function downloadPreview(contents:string, name:string) {
  const url = URL.createObjectURL(new Blob([contents], {type:'text/plain'}))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(()=>URL.revokeObjectURL(url),1000)
  return name
}

export async function exportTrace(key: Key, device: string): Promise<{path: string; count: number} | null> {
  if (!isTauri()) {
    return {path:downloadPreview('0 0 100 8 1\n','io-demo.trace'),count:1}
  }
  return invoke('export_trace', {key, device})
}

export async function exportFio(id:string, device:string, directory:string): Promise<string|null> {
  if (!isTauri()) return downloadPreview(await desktop('long_trace_fio_text',{id,device,directory}),'workload-demo.fio')
  return invoke('export_fio',{id,device,directory})
}
