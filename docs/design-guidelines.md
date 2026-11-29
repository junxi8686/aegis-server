# 设计与平台规范（MD3 + Apple HIG）—— 所有 UI 任务开工前必读

> 来源：Material Design 3 <https://m3.material.io/>（布局/组件/动效/无障碍）、Android 自适应布局指南 <https://developer.android.com/design/ui/mobile/guides/layout-android>、Apple Human Interface Guidelines <https://developer.apple.com/design/human-interface-guidelines/>。
> 冲突处理：**安卓端以 MD3 为准，桌面端（Linux）也用 MD3（Compose 同源），将来 iOS 版以 HIG 为准**；两者在「信息层级、留白、可点区域、动效时长」上取交集。

## 1. 窗口尺寸与自适应（Android + 桌面同一套断点）

| 尺寸类 | 宽度 | 导航 | 内容 |
| --- | --- | --- | --- |
| Compact | < 600dp | 底部 `NavigationBar` | 单栏 |
| Medium | 600–839dp | 左侧 `NavigationRail` | 单栏（可加次级面板） |
| Expanded | ≥ 840dp | `NavigationRail` | **列表 + 详情双栏**（列表 320–360dp，详情自适应） |

- 桌面窗口用同一套断点（Compose Desktop 的 dp 与 Android 一致），窗口拉伸实时切换，不重建状态。
- 双栏时列表选中项要有 `selected` 背景；单栏进出详情用返回栈。
- 折叠屏/平板横竖屏切换属于同一套尺寸类，不要另写逻辑。

## 2. MD3 组件硬规则（评审会照着查）

- **颜色**：只用 `MaterialTheme.colorScheme` 的角色（primary / onPrimary / primaryContainer / surface / surfaceContainer{Low,High,Highest} / outline / error / onSurfaceVariant）。禁止 `Color(0xFF...)` 直接写在组件上（语义色如在线绿、已注销灰要抽成具名常量并注明理由）。
- **字体**：`MaterialTheme.typography` 的 15 档（displayLarge…labelSmall）。正文 `bodyMedium`(14sp)/`bodyLarge`(16sp)，标题 `titleLarge`(22sp)，辅助 `labelMedium`。
- **形状**：`MaterialTheme.shapes`（extraSmall 4 / small 8 / medium 12 / large 16 / extraLarge 28）。卡片 = medium，对话框 = extraLarge，按钮默认 full（胶囊）。
- **高度**：TopAppBar 64dp；`NavigationBar` 80dp；`NavigationRail` 宽 80dp；列表项最小 56dp（双行 72dp）；按钮最小高度 40dp、主操作 48–56dp；图标 24dp。
- **间距**：4 的倍数；左右 16dp；列表项内 16dp；分组间距 24dp；卡片之间 12–16dp。
- **可点区域**：≥ 48×48dp（视觉可小，触摸区补 padding）。
- **状态**：hover / focus / pressed / disabled 都要有（M3 组件自带，别覆盖掉）。
- **对话框**：`AlertDialog` 默认形状，按钮右对齐，破坏性操作按钮用 `error` 色且放右侧。
- **禁用**：不给按钮写死高度/圆角、不自绘指示器、不用自定义阴影代替 elevation 层级。

## 3. 动效（MD3 motion）

- 时长：小元件 100–200ms，页面/容器 200–300ms；缓动 `cubic-bezier(.2,0,0,1)`（标准）/ `(.4,0,1,1)`（加速）。
- 只动 `transform`/`opacity`；`AnimatedVisibility`、`AnimatedContent`、`animateFloatAsState` 优先。
- 尊重系统「动画时长缩放 = 0」与无障碍设置，全部跳过。
- 不做：无限循环装饰动画（加载骨架除外）、大面积视差、长列表逐项无限动画。

## 4. 无障碍（两边都要）

- 正文对比度 ≥ 4.5:1，大字 ≥ 3:1；深色模式单独核对。
- 所有图标按钮要有 `contentDescription`；纯装饰 `contentDescription = null`。
- 支持系统字体放大（1.3×）不截断：避免写死高度、用 `wrapContentHeight`。
- 语义化：标题用 `heading()`、可点区域用 `Role.Button`。

## 5. Apple HIG 差异（写给将来的 iOS 端，安卓端不照搬）

- 导航：iOS 用 `TabBar`（底部）+ `NavigationStack`（右滑返回），不用 NavigationRail；大标题（Large Title）随滚动收起。
- 控件：开关用 `Toggle`、分段控件 `SegmentedControl`、操作表 `ActionSheet`（对应 MD3 的 ModalBottomSheet）。
- 间距：左右 16pt，列表行 44pt；点击高亮是整行淡灰，不是水波纹。
- 文案：中文用「设置」「我的」，英文用 Sentence case。
- 动效：转场用系统 `push`（右进右出），弹窗从底部升起。

## 6. 桌面端（Linux / Compose Desktop）额外要求

- 窗口最小 900×600；支持窗口拉伸、最大化、多窗口不做。
- 鼠标 hover 要有反馈；键盘：`Enter` 发送、`Shift+Enter` 换行、`Esc` 关面板/对话框、`Ctrl+K` 搜索。
- 滚动条用系统样式，不做隐藏式滚动条（桌面用户需要位置感）。
- 右键菜单（会话/消息）用 `ContextMenu`（桌面专属），移动端不显示。
- 字体用系统字体栈（Noto Sans CJK / 思源黑体），不要打包字体。

## 7. 验收清单（每个 UI 任务自检）

- [ ] 三档尺寸都看过（Compact/Medium/Expanded），没有截断、没有叠字
- [ ] 颜色/字体/形状全部来自 theme token
- [ ] 可点区域 ≥48dp，图标有 description
- [ ] 深浅色都过一遍
- [ ] 动效 ≤300ms 且能随系统关闭
- [ ] 桌面端：hover/键盘/滚动条/右键菜单齐了
