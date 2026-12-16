import type { ReactNode } from 'react'
import './shared.css'

export function MetricCard({label,value,help,children}: {
  label:string; value:ReactNode; help?:ReactNode; children?:ReactNode
}) {
  return <section className="rd-metric-card" aria-label={label}>
    <div className="rd-metric-label">{label}{help}</div>
    <div className="rd-metric-value">{value}</div>
    {children}
  </section>
}
