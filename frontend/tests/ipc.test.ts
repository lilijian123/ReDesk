import { describe, expect, it, vi } from 'vitest'
import { unwrap } from '../src/lib/tauri'
import { createMock } from '../src/lib/mock'
import { usePreferences } from '../src/lib/store'
import { formatAiReply, formatBytes } from '../src/lib/format'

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
  it('stops a mock capture when the output disk reaches its reserve', async () => {
    vi.useFakeTimers()
    try {
      const mock = createMock()
      const min_free_bytes = 18*1024**3-1
      await mock('long_trace_start', {pid:null,created:null,devices:['/dev/sda'],directory:'/tmp',
        options:{stop_on_close:false,stop_on_target_exit:false,min_free_bytes}})
      vi.advanceTimersByTime(1000)
      const state = await mock('state')
      expect(state.long_trace.sessions[0]).toMatchObject({status:'stopped',reason:'low_disk'})
    } finally {
      vi.useRealTimers()
    }
  })
  it('requires a scan and a single-use cleanup preview', async () => {
    const mock = createMock()
    const input = {workspace:'cleanup' as const, ids:['demo-log']}
    await expect(mock('cleanup_preview', input)).rejects.toThrow()
    await mock('scan', {workspace:'cleanup', roots:['/home/demo/Downloads'], kind:'folder'})
    const preview = await mock('cleanup_preview', input)
    await mock('cleanup_execute', {workspace:'cleanup', token:preview.token, confirm_medium:false})
    await expect(mock('cleanup_execute', {workspace:'cleanup', token:preview.token, confirm_medium:false})).rejects.toThrow()
    expect(await mock('reports', {workspace:'cleanup'})).toHaveLength(1)
  })
})
