/* ReUI Kanban（copy-and-own 裁剪版），component-catalog「看板」标准件。
   拷贝源：https://reui.io/r/kanban.json（2026-12-02 拉取），已核对与
   keenthemes/reui 仓库 registry-reui/bases/base/reui/kanban.tsx 在提交
   3b67464bcad3c29fbdb12437afb70153384eee19（v2.8.0，2026-10-11）逐字节一致
   （仅缺文件末尾换行）。上游许可证 MIT，Copyright (c) 2025 Keenthemes Inc，
   许可全文见文件末尾。

   按 DESIGN.md §4.2 只保留「跨列移动」所需部分，并完成 TW3 兼容改写：
   - 条目只经手柄拖动（KanbanItemHandle，原生 button），落点只认列
     （KanbanColumn 即 droppable）：不做同列重排与列排序，因而不引入上游
     登记的 @dnd-kit/sortable、@dnd-kit/utilities 与 @base-ui/react；上游的
     多态渲染（useRender/mergeProps）一并去掉，组件固定渲染 div 与 button；
   - 仅 onMove 模式：组件从不改写数据，落点交由调用方判定与提交；未命中
     任何列、Esc 取消不触发 onMove，落回原列由调用方按 activeContainer 与
     overContainer 自行忽略；
   - Esc 只取消拖动、不连带关闭外层弹层（见 Kanban 内的按键拦截）；
   - 不装 KeyboardSensor（会与手柄 button 的回车/空格激活冲突）：键盘与触屏
     的移动替代入口由调用方的手柄点击承担；
   - 拖动预览 portal 到 document.body，层级取弹窗最高层之上（弹窗内使用时不
     被盖住），并关闭指针事件（不拦截落点列与手柄的点击）。dnd-kit 给预览
     写了行内 z-index，工具类压不过它，故层级经 style 下发。
   首个消费方：超级助手任务中心（MulticaTaskBoard）。 */
import * as React from 'react'
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  MouseSensor,
  TouchSensor,
  getFirstCollision,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from '@dnd-kit/core'
import { createPortal } from 'react-dom'

import { cn } from '@/lib/utils'

interface KanbanContextValue {
  /** 正在拖动的条目 id；没有拖动时为 null */
  activeId: string | null
  /** 正在拖动的条目起始列 id；条目未登记时为 undefined */
  activeContainer: string | undefined
  /** 条目挂载时登记所属列，返回注销函数 */
  registerItem: (id: string, container: string) => () => void
}

const KanbanContext = createContext<KanbanContextValue | null>(null)

/** 列 id：由 KanbanColumn 提供，KanbanItem 据此登记所属列 */
const KanbanColumnContext = createContext<string | undefined>(undefined)

interface KanbanItemContextValue {
  listeners: ReturnType<typeof useDraggable>['listeners']
  isDragging: boolean
  disabled: boolean
  /** dnd-kit 隐藏操作说明的 id，供手柄的 aria-describedby 引用 */
  describedBy: string
}

const KanbanItemContext = createContext<KanbanItemContextValue | null>(null)

function useKanbanContext() {
  const context = useContext(KanbanContext)
  if (!context) throw new Error('KanbanColumn、KanbanItem、KanbanOverlay 必须渲染在 Kanban 内。')
  return context
}

const MOUSE_SENSOR_OPTIONS = { activationConstraint: { distance: 10 } }
const TOUCH_SENSOR_OPTIONS = { activationConstraint: { delay: 250, tolerance: 5 } }
const MEASURING_CONFIG = {
  droppable: { strategy: MeasuringStrategy.Always },
}
/** 预览层级与 ui/dialog 的 top 层同式：高于弹窗内容与其内的下拉，低于 tooltip 与 toast */
const OVERLAY_Z_INDEX = 'calc(var(--z-modal) + 20)'

const DEFAULT_ACCESSIBILITY: NonNullable<KanbanProps['accessibility']> = {
  screenReaderInstructions: {
    draggable: '按住移动手柄，把条目拖到目标列后松开；按 Esc 取消拖动。键盘移动请激活手柄按钮。',
  },
  announcements: {
    onDragStart: ({ active }) => `已拿起条目 ${active.id}`,
    onDragOver: ({ active, over }) =>
      over ? `条目 ${active.id} 移到 ${over.id} 上方` : `条目 ${active.id} 不在任何列上方`,
    onDragEnd: ({ active, over }) => (over ? `条目 ${active.id} 已放到 ${over.id}` : `条目 ${active.id} 已放下`),
    onDragCancel: ({ active }) => `已取消拖动，条目 ${active.id} 已放回`,
  },
}

/** 落点只认列，且只看指针：指针所在的列；指针在列间缝隙内（仍在网格范围内）沿用上一个
 *  落点，避免跨列时高亮闪烁；指针离开整个网格则没有落点——宁可让这一拖作废，也不把
 *  「拖出去取消」误判成移动 */
function useKanbanCollisionDetection(rootRef: React.RefObject<HTMLDivElement | null>) {
  const lastOverIdRef = useRef<UniqueIdentifier | null>(null)
  const reset = useCallback(() => {
    lastOverIdRef.current = null
  }, [])
  const collisionDetection = useCallback<CollisionDetection>(
    (args) => {
      // 没有指针坐标只出现在键盘拖动，本组件未装 KeyboardSensor；保守回退矩形相交
      if (!args.pointerCoordinates) return rectIntersection(args)
      const overId = getFirstCollision(pointerWithin(args), 'id')
      if (overId != null) {
        lastOverIdRef.current = overId
        return [{ id: overId }]
      }
      const root = rootRef.current
      const lastOverId = lastOverIdRef.current
      if (root && lastOverId != null) {
        const { left, right, top, bottom } = root.getBoundingClientRect()
        const { x, y } = args.pointerCoordinates
        if (x >= left && x <= right && y >= top && y <= bottom) return [{ id: lastOverId }]
      }
      return []
    },
    [rootRef],
  )
  return { collisionDetection, reset }
}

export interface KanbanMoveEvent {
  event: DragEndEvent
  activeId: string
  /** 起始列；条目在拖动中被卸载（不再登记）时为 undefined */
  activeContainer: string | undefined
  overContainer: string
}

export interface KanbanProps extends Omit<ComponentProps<'div'>, 'children' | 'onDragStart' | 'onDragEnd'> {
  children: ReactNode
  /** 条目落到任一列时触发（含落回原列）；未命中任何列或 Esc 取消不触发 */
  onMove: (event: KanbanMoveEvent) => void
  onDragStart?: (event: DragStartEvent) => void
  onDragEnd?: (event: DragEndEvent) => void
  onDragCancel?: (event: DragCancelEvent) => void
  /** 覆盖读屏播报与操作说明（默认中文，按条目 id 播报） */
  accessibility?: ComponentProps<typeof DndContext>['accessibility']
}

function Kanban({
  children,
  className,
  onMove,
  onDragStart,
  onDragEnd,
  onDragCancel,
  accessibility,
  ...props
}: KanbanProps) {
  const [active, setActive] = useState<{ id: string; container: string | undefined } | null>(null)
  // 条目 id → 所在列 id。各列各自取数、数据不经过本组件，故由条目挂载时自行登记；
  // 只在事件回调里读取，不参与渲染
  const [itemContainers] = useState(() => new Map<string, string>())
  const rootRef = useRef<HTMLDivElement>(null)
  const { collisionDetection, reset: resetCollisionMemory } = useKanbanCollisionDetection(rootRef)
  const sensors = useSensors(
    useSensor(MouseSensor, MOUSE_SENSOR_OPTIONS),
    useSensor(TouchSensor, TOUCH_SENSOR_OPTIONS),
  )

  const registerItem = useCallback(
    (id: string, container: string) => {
      itemContainers.set(id, container)
      return () => {
        if (itemContainers.get(id) === container) itemContainers.delete(id)
      }
    },
    [itemContainers],
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const id = String(event.active.id)
      resetCollisionMemory()
      setActive({ id, container: itemContainers.get(id) })
      onDragStart?.(event)
    },
    [itemContainers, onDragStart, resetCollisionMemory],
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActive(null)
      const over = event.over
      if (over) {
        const id = String(event.active.id)
        onMove({ event, activeId: id, activeContainer: itemContainers.get(id), overContainer: String(over.id) })
      }
      onDragEnd?.(event)
    },
    [itemContainers, onDragEnd, onMove],
  )

  const handleDragCancel = useCallback(
    (event: DragCancelEvent) => {
      setActive(null)
      onDragCancel?.(event)
    },
    [onDragCancel],
  )

  const contextValue = useMemo(
    () => ({ activeId: active?.id ?? null, activeContainer: active?.container, registerItem }),
    [active, registerItem],
  )

  // Esc 只取消拖动，不连带关闭外层弹层：dnd-kit 与 Radix 弹层都在 document 捕获阶段
  // 监听 keydown，这里在更外层的 window 抢先 preventDefault——dnd-kit 照常取消拖动，
  // 弹层按 defaultPrevented 判定「已处理」而不关闭。仅在拖动期间挂载。
  const dragging = active !== null
  React.useEffect(() => {
    if (!dragging) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault()
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [dragging])

  return (
    <KanbanContext.Provider value={contextValue}>
      <DndContext
        sensors={sensors}
        accessibility={{ ...DEFAULT_ACCESSIBILITY, ...accessibility }}
        measuring={MEASURING_CONFIG}
        collisionDetection={collisionDetection}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <div
          data-slot="kanban"
          data-dragging={active !== null}
          className={cn(active !== null && '!cursor-grabbing', className)}
          {...props}
          // 根节点 ref 由组件持有（判定指针是否仍在网格内），调用方不可覆盖
          ref={rootRef}
        >
          {children}
        </div>
      </DndContext>
    </KanbanContext.Provider>
  )
}

export interface KanbanColumnProps extends ComponentProps<'div'> {
  /** 列 id，同时是落点 id */
  value: string
}

function KanbanColumn({ value, className, ...props }: KanbanColumnProps) {
  const { activeId, activeContainer } = useKanbanContext()
  const { setNodeRef, isOver } = useDroppable({ id: value })
  // 拖回原列不算落点：原列不高亮，避免把无效移动提示成可放置
  const isDropTarget = isOver && activeId !== null && activeContainer !== value

  return (
    <KanbanColumnContext.Provider value={value}>
      <div
        ref={setNodeRef}
        data-slot="kanban-column"
        data-value={value}
        data-drop-target={isDropTarget ? '' : undefined}
        className={cn('flex flex-col', isDropTarget && 'ring-2 ring-ring', className)}
        {...props}
      />
    </KanbanColumnContext.Provider>
  )
}

export interface KanbanItemProps extends ComponentProps<'div'> {
  value: string
  /** 禁止拖动（手柄随之禁用）；条目本身的其他控件不受影响 */
  disabled?: boolean
  /** 随条目带进 dnd-kit 事件的调用方数据（event.active.data.current），如条目本身 */
  data?: Record<string, unknown>
}

function KanbanItem({ value, disabled = false, data, className, ...props }: KanbanItemProps) {
  const container = useContext(KanbanColumnContext)
  const { registerItem } = useKanbanContext()
  if (container === undefined) throw new Error('KanbanItem 必须渲染在 KanbanColumn 内。')
  const { setNodeRef, listeners, attributes, isDragging } = useDraggable({ id: value, data, disabled })
  useLayoutEffect(() => registerItem(value, container), [registerItem, value, container])

  return (
    <KanbanItemContext.Provider
      value={{ listeners, isDragging, disabled, describedBy: attributes['aria-describedby'] }}
    >
      <div
        ref={setNodeRef}
        data-slot="kanban-item"
        data-value={value}
        data-dragging={isDragging}
        data-disabled={disabled}
        className={cn(isDragging && 'opacity-50', className)}
        {...props}
      />
    </KanbanItemContext.Provider>
  )
}

export type KanbanItemHandleProps = ComponentProps<'button'>

/** 拖动手柄：原生 button，回车/空格按普通点击处理，点击行为由调用方决定 */
function KanbanItemHandle({ className, disabled, 'aria-describedby': describedByProp, ...props }: KanbanItemHandleProps) {
  const item = useContext(KanbanItemContext)
  if (!item) throw new Error('KanbanItemHandle 必须渲染在 KanbanItem 内。')
  const { listeners, isDragging, disabled: itemDisabled, describedBy } = item
  const description = [describedBy, describedByProp].filter(Boolean).join(' ') || undefined

  return (
    <button
      data-slot="kanban-item-handle"
      data-dragging={isDragging}
      data-disabled={itemDisabled}
      aria-describedby={description}
      className={cn('cursor-grab touch-none select-none', className)}
      {...listeners}
      disabled={disabled || itemDisabled}
      {...props}
      // 拖动手柄永不提交表单：固定 type，调用方无法覆盖
      type="button"
    />
  )
}

export interface KanbanOverlayProps extends Omit<ComponentProps<typeof DragOverlay>, 'children'> {
  /** 默认关闭落点动画：调用方通常在落点后立即打开确认框，残留的预览会压在确认框上 */
  children?: ReactNode | ((params: { value: string | null }) => ReactNode)
}

/** 拖动预览：无指针事件、对辅助技术隐藏，portal 到 body 并置于弹窗之上 */
function KanbanOverlay({ children, className, style, ...props }: KanbanOverlayProps) {
  const { activeId } = useKanbanContext()

  const content =
    activeId !== null && children
      ? typeof children === 'function'
        ? children({ value: activeId })
        : children
      : null

  return createPortal(
    <DragOverlay
      dropAnimation={null}
      className={cn('pointer-events-none', className)}
      style={{ zIndex: OVERLAY_Z_INDEX, ...style }}
      {...props}
    >
      <div aria-hidden="true">{content}</div>
    </DragOverlay>,
    document.body,
  )
}

export { Kanban, KanbanColumn, KanbanItem, KanbanItemHandle, KanbanOverlay }

/*
MIT License

Copyright (c) 2025 Keenthemes Inc

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
