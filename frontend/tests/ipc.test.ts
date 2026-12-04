import { describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { desktop, exportFio, exportTrace, pickFolder, pickTraceFile, unwrap } from '../src/lib/tauri'
import { usePreferences } from '../src/lib/store'
import { formatAiReply, formatBytes } from '../src/lib/format'

vi.mock('@tauri-apps/api/core', () => ({invoke:vi.fn()}))
vi.mock('@tauri-apps/plugin-dialog', () => ({open:vi.fn()}))

describe('React desktop', () => {
  it('normalizes the IPC reply', () => {
    expect(unwrap({ok:true, data:42})).toBe(42)
    expect(() => unwrap({ok:false,error:'预览已过期'})).toThrow('预览已过期')
  })
  it('keeps UI theme in Zustand', () => {
    usePreferences.getState().setTheme('light')
    expect(usePreferences.getState().theme).toBe('light')
  })
  it('formats byte values without hiding zero', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(null)).toBe('—')
    expect(formatBytes(1024)).toBe('1 KiB')
  })
  it('caps displayed AI text at 180 characters and three lines', () => {
    expect(formatAiReply('一\n二\n三\n四')).toBe('一\n二\n三')
    expect(Array.from(formatAiReply('😀'.repeat(181)))).toHaveLength(180)
  })
  it('passes the action and payload through the native bridge', async () => {
    const payload = {id:'session',device:'/dev/sda'}
    vi.mocked(invoke).mockResolvedValueOnce({ok:false,error:'请选择该采集会话中的块设备'})
    await expect(desktop('long_trace_fio_profile',payload)).rejects.toThrow('请选择该采集会话中的块设备')
    expect(invoke).toHaveBeenLastCalledWith('desktop_call',{action:'long_trace_fio_profile',payload})

    vi.mocked(invoke).mockResolvedValueOnce({ok:true,data:[]})
    await expect(desktop('process_limit_rules')).resolves.toEqual([])
    expect(invoke).toHaveBeenLastCalledWith('desktop_call',{action:'process_limit_rules',payload:{}})
  })

  it('preserves native fio export cancellation', async () => {
    const args = {id:'session',device:'/dev/sda',directory:'/tmp'}
    vi.mocked(invoke).mockResolvedValueOnce(null)
    await expect(exportFio(args.id,args.device,args.directory)).resolves.toBeNull()
    expect(invoke).toHaveBeenLastCalledWith('export_fio',args)
  })

  it('passes native file picker results through unchanged', async () => {
    vi.mocked(open).mockResolvedValueOnce(null).mockResolvedValueOnce('/tmp/capture.log')
    await expect(pickFolder()).resolves.toBeNull()
    expect(open).toHaveBeenLastCalledWith({directory:true,multiple:false})
    await expect(pickTraceFile()).resolves.toBe('/tmp/capture.log')
    expect(open).toHaveBeenLastCalledWith({directory:false,multiple:false})
  })

  it('preserves the path and row count from native MQSim export', async () => {
    const reply = {path:'/tmp/capture.trace',count:3}
    vi.mocked(invoke).mockResolvedValueOnce(reply)
    await expect(exportTrace([7,12],'/dev/sda')).resolves.toEqual(reply)
    expect(invoke).toHaveBeenLastCalledWith('export_trace',{key:[7,12],device:'/dev/sda'})
  })
})
