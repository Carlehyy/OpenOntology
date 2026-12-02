/**
 * 组件选型策展（单一事实源）：新功能/UI 改动先查这张表，再动手。
 *
 * 与治理的关系：
 * - DESIGN.md §4 定义组件来源分层；components/README.md 定义引入流程与硬规则；
 *   本文件把「场景 → 标准组件」钉死，人和编码 agent 一律查表选型，
 *   不得在表外临场引入新组件体系。
 * - status 含义：
 *   - vendored  ：已入库，直接 import 使用；
 *   - available ：上游（reui.io / antd）已策展可用，按 components/README.md
 *                 引入流程拷贝入库后才可使用；
 *   - exception ：beUI（motion-ui）例外层存量，仅限列出的现存消费方继续维护，
 *                 新代码禁用（CI 门禁 check:component-convergence 强制）。
 */

export interface ComponentCatalogEntry {
  /** 交互场景（人读） */
  scenario: string
  /** 标准组件与 import 路径（vendored 时） */
  component: string
  status: 'vendored' | 'available' | 'exception'
  /** 选型要点与注意事项 */
  note?: string
}

export const COMPONENT_CATALOG: ComponentCatalogEntry[] = [
  {
    scenario: '单选下拉（筛选条、表单字段；选项静态、数量有限）',
    component: "Select 系列（@/components/ui/select）",
    status: 'vendored',
    note: 'reUI/shadcn 同源，Radix 原语；空值「全部」项用哨兵值映射（Radix 不允许空字符串 value）。',
  },
  {
    scenario: '可搜索单选（选项多或异步加载）',
    component: 'reUI Combobox / Autocomplete',
    status: 'available',
    note: '按 components/README.md 引入流程拷贝入库（含 cmdk 依赖闭包）。',
  },
  {
    scenario: '多选筛选',
    component: 'reUI Combobox 多选模式',
    status: 'available',
    note: '存量 motion-ui MultiSelect 仅插件社区页在用（exception），新页面一律引入 reUI 多选。',
  },
  {
    scenario: '弹窗 / 对话框',
    component: "Dialog（@/components/ui/dialog）或 Modal（@/components/ui/Modal）",
    status: 'vendored',
    note: '需要中心 morph 动效过渡时才允许用 motion-ui CenterMorphModal（exception，新增须 PR 说明）。',
  },
  {
    scenario: '页面级边缘滑出抽屉（跨页面/跨页签的上下文详情）',
    component: 'Sheet（@/components/ui/sheet，Radix Dialog 封装）',
    status: 'vendored',
    note: '模态侧滑（焦点陷阱、Esc 与遮罩关闭）；必须渲染 SheetTitle。存量消费方 InstanceDetailDrawer。画布内的浮动详情（如本体结构页 DetailPanel/SentinelDetailPanel）不选 Sheet，沿用页内 absolute 浮动卡片模式，避免遮罩锁住画布交互。',
  },
  {
    scenario: 'Tooltip 气泡提示',
    component: "Tooltip（@/components/ui/tooltip，Radix 原语）",
    status: 'vendored',
    note: 'shadcn/reUI 同源，按 components/README.md 引入流程入库（token 换肤 + --z-tooltip 层级）；首个消费方：超级助手消息通知弹窗图标操作钮。存量 motion-ui Tooltip 为世界模型/插件社区页 exception。',
  },
  {
    scenario: '瞬时消息提示（操作结果/全局反馈 toast）',
    component: "sonner（import { toast } from 'sonner'；全局 <Toaster /> 挂载于 App.tsx，组件本体为 shadcn 官方原文 @/components/ui/sonner）",
    status: 'vendored',
    note: '位置统一 top-center、层级 --z-toast:1100（DESIGN.md §4.3，挂载 props 固化）；样式走 shadcn 官方封装 + 平台令牌（bg-background 等，.dark 自动翻转）。确认类交互用 Dialog/ConfirmDialog，表单校验错误用内联提示，不进 toast；禁止引入 react-hot-toast/react-toastify/antd message 等平行实现（check:component-convergence 强制）。',
  },
  {
    scenario: '开关 Switch / 复选 Checkbox',
    component: 'reUI Switch / Checkbox',
    status: 'available',
    note: '存量 motion-ui Switch/Checkbox 为 exception；同一组件子树内不得混用两套体系（README 硬规则）。',
  },
  {
    scenario: '表格、树、穿梭、级联等重数据交互',
    component: 'antd 6（全局 ConfigProvider 已对齐平台色）',
    status: 'vendored',
    note: '大型数据网格可评估 reUI DataGrid（available），引入前需在 PR 说明与 antd 的边界。',
  },
  {
    scenario: '看板（需要跨列移动或写入的交互式看板）',
    component: "Kanban 系列（@/components/ui/kanban）",
    status: 'vendored',
    note: 'ReUI Kanban 裁剪版（拷贝源 reui.io/r/kanban.json，对应 keenthemes/reui 提交 3b67464bcad3c29fbdb12437afb70153384eee19，MIT，2026-12-02 拷贝）：只保留「手柄拖动 + 列落点 + onMove」，不含同列重排与列排序，依赖仅 @dnd-kit/core 6.3.1（精确锁定）。组件从不改写数据，落点由消费方确认后提交；键盘/触屏移动由消费方的手柄点击承担（不装 KeyboardSensor）。只读、按状态分列且各列独立服务端分页的状态展示（无 DnD）仍不引入，直接用 ui/Button、ui/Badge 与语义令牌网格实现。首个消费方：超级助手任务中心（跨列改状态）。',
  },
  {
    scenario: '日期/日程、甘特、步骤条、文件上传等复合控件',
    component: 'reUI 自研件（Calendar / Gantt / Stepper / File Upload）',
    status: 'available',
    note: 'reui.io 拷贝源码，按 DESIGN.md §4.2 换肤（hex → 平台 token）。',
  },
  {
    scenario: '数字滚动、弹簧手势、morph 过渡等动效原语',
    component: 'motion-ui（AnimatedNumber / ease.ts / hooks）',
    status: 'exception',
    note: 'reUI 无平替的动效能力；新代码默认禁用，确有动效需求须在 PR 说明并经维护者确认。',
  },
  {
    scenario: '命令面板 / 全局搜索（⌘K 唤起、服务端或本地检索）',
    component: "Command 系列（@/components/ui/command）",
    status: 'vendored',
    note: 'cmdk 封装（shadcn/reUI 同源）；服务端异步检索必须 shouldFilter={false} 关掉 cmdk 本地过滤。首个消费方：超级助手工作台全局搜索。',
  },
  {
    scenario: '侧栏分组导航（分区块标题 + 菜单项列表）',
    component: "Sidebar 展示原语（@/components/ui/sidebar）",
    status: 'vendored',
    note: 'shadcn Sidebar 的展示子集（Group/Menu/MenuButton 等），不含应用壳折叠逻辑；首个消费方：超级助手工作台历史会话分组。',
  },
  {
    scenario: '代码 / YAML / Markdown 长文本编辑器（行号、语法高亮、受控文本）',
    component: "CodeMirror（@uiw/react-codemirror + @codemirror/* 扩展）",
    status: 'vendored',
    note: '存量消费方：世界模型开发页 / 数据流水线脚本页 / 插件社区开发页；本体详情「本体结构 → 业务文档」弹窗的 Markdown 正文长文编辑也走本条目（受控 + 折行 + 轻量 Markdown 流式高亮，主题取 odg-scope 浅色语义变量）。语言包按需追加（lang-python 已入库，任务实例编排页引入 lang-yaml）；Markdown 不引入 lang-markdown，用 @codemirror/language 内置 StreamLanguage。高亮配色沿用 GitHub light 风格常量，注释不用斜体（中文字形防糊）。',
  },
  {
    scenario: '右键上下文菜单（对象行/画布元素的右键快捷操作）',
    component: "ContextMenu 系列（@/components/ui/context-menu）",
    status: 'vendored',
    note: 'shadcn 官方 context-menu（Radix @radix-ui/react-context-menu）按引入流程入库，色板换平台 token；Portal 定位、键盘导航、Esc/点击外部关闭内置。首个消费方：超级助手工作台会话列表（操作/配置快捷/审计三段，段间分隔线，无分组标题）。存量 palantir-graph Canvas.tsx 手写右键菜单为收敛对象（touch-to-migrate），迁移时替换为该标准件。',
  },
  {
    scenario: '二维码展示（扫码访问 / 设备配对）',
    component: "antd QRCode（import { QRCode } from 'antd'）",
    status: 'vendored',
    note: 'antd 6 内置（@rc-component/qrcode 随 antd 入库），组件自带白底衬边；固定黑码白底，扫码可靠性优先于主题色。首个消费方：个人资料弹窗「远程访问」tab（RemoteAccessSection）。',
  },
]

/** exception 层现存消费方之外新增 import 会被 CI 拦截（scripts/check-component-convergence.mjs）。 */
