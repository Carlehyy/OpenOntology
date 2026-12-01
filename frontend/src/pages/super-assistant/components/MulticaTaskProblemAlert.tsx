import { Alert } from '@/components/ui/Alert'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/utils'
import { taskFailureText, type MulticaTaskProblem } from '../multicaTaskModel'

/** 任务中心内小尺寸按钮的触屏下限：窄屏抬到 44px，桌面保持 h-8 紧凑行高 */
export const TASK_TOUCH_BUTTON = 'max-md:h-11'

/** 失败提示：结构化失败给出固定文案，服务端说明作为补充行，下一步动作由调用方决定 */
export default function MulticaTaskProblemAlert({ problem, action, className }: {
  problem: MulticaTaskProblem
  /** 该失败对应的下一步（重试 / 重新加载 / 返回看板 …） */
  action?: { label: string; onClick: () => void; loading?: boolean }
  className?: string
}) {
  const text = taskFailureText(problem)
  return (
    <Alert role="alert" variant="danger" className={cn('mb-2', className)}>
      <p>{text}</p>
      {problem.message && problem.message !== text && (
        <p className="mt-0.5 break-words text-xs leading-5 text-muted-foreground">{problem.message}</p>
      )}
      {action && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn('mt-2 bg-card', TASK_TOUCH_BUTTON)}
          onClick={action.onClick}
          loading={action.loading}
        >
          {action.label}
        </Button>
      )}
    </Alert>
  )
}
