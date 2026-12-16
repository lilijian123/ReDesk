import type { Point } from '../lib/contracts'
import { labels, resourceValue, type Resource } from '../lib/aiTrend'
import { MetricCard } from './MetricCard'
import { Sparkline } from './Sparkline'

export function AiMetricCard({metric,value,points}: {metric:Resource; value:number|null; points:Point[]}) {
  const formatted = resourceValue(metric,value)
  const [amount,unit] = formatted.split(/(?=%)|(?= )/)
  return <div className="ai-metric" data-resource={metric}>
    <MetricCard label={labels[metric]} value={<>{amount}{unit && <small>{unit}</small>}</>}>
      <Sparkline label={labels[metric]+' · 按采样顺序'} values={points.map(([,y])=>y)}/>
    </MetricCard>
  </div>
}
