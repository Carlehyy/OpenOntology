import { Badge, type BadgeProps } from '@/components/ui/Badge'
import type { TaskExecutionState } from '../multicaTaskModel'

const EXECUTION_BADGE: Record<TaskExecutionState, [string, BadgeProps['variant']]> = {
  running: ['运行中', 'success'],
  dispatched: ['派发中', 'info'],
  waiting_local_directory: ['等待本地目录', 'warning'],
  queued: ['排队中', 'secondary'],
  deferred: ['等待唤醒', 'secondary'],
  none: ['暂无活动执行', 'outline'],
  pending: ['读取执行状态…', 'outline'],
  unknown: ['执行状态不可确认', 'outline'],
}

export default function MulticaTaskExecutionBadge({ state }: { state: TaskExecutionState }) {
  const [label, variant] = EXECUTION_BADGE[state]
  return (
    <Badge variant={variant} className="whitespace-nowrap px-1.5 py-0 text-[11px] leading-5"
      title={`智能体执行：${label}`} data-multica-task-execution={state}>
      {label}
    </Badge>
  )
}
