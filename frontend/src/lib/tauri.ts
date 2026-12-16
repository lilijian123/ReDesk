import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import type { Key, Reply, Transport } from './contracts'

export type { LimitRule, LimitRuleDraft, ProcessLimits } from './contracts'

export function unwrap<T>(reply: Reply<T>): T {
  if (!reply || typeof reply.ok !== 'boolean') throw new Error('无效的桌面服务响应')
  if (!reply.ok) throw new Error(reply.error)
  return reply.data
}

export function errorMessage(error: unknown) {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : '桌面操作未完成'
}

export const desktop: Transport = async (action, ...args) => {
  try {
    return unwrap(await invoke('desktop_call', {action, payload: args[0] ?? {}}))
  } catch (error) {
    throw new Error(errorMessage(error))
  }
}

export async function pickFolder() {
  return open({directory: true, multiple: false})
}

export async function pickTraceFile() {
  return open({directory: false, multiple: false})
}

export async function exportTrace(key: Key, device: string): Promise<{path: string; count: number} | null> {
  return invoke('export_trace', {key, device})
}

export async function exportTxt(id:string): Promise<{path:string; count:number}|null> {
  return invoke('export_txt',{id})
}

export async function exportFio(id:string, device:string, directory:string): Promise<string|null> {
  return invoke('export_fio',{id,device,directory})
}
