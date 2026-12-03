export function formatBytes(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const unit = value === 0 ? 0 : Math.max(0, Math.min(4, Math.floor(Math.log(Math.abs(value)) / Math.log(1024))))
  return new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 1}).format(value / 1024 ** unit) + ' ' + units[unit]
}

export function formatAiReply(value: string) {
  return Array.from(value.trim().split(/\r?\n/).slice(0, 3).join('\n')).slice(0, 180).join('')
}
