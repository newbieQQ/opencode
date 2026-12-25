# 2026-12-25 手机端浮岛主题与设置外观合并实施记录

## 目标与范围

- 为 `mobile/android` 新增 `AppTheme.Islands`（raw value `islands`，主题列表第 3 位，紧跟 System、OpenCode），并设为全新存储的默认主题；保留已保存的旧主题值（如 `oc-2`、`system`、`tokyonight`）解码与用户明确选择。
- 保留上游原生布局为其余 48 个主题的默认行为；仅当 `isIslands`（`OpenCodeTheme.isIslands`）时启用浮岛抽屉、浮岛表面与圆角 token，做到可热切换。
- 将设置首页独立的「语言」行并入「外观」页（模式 + 主题 + 语言），复用既有 `SettingsPage.Language` 子页与 `SettingsReturnFocus`。
- 新增 63 份 `core_theme_islands_title` 翻译（英文 `Islands` + 62 个非英文语言，简体 `孤岛`、繁体 `孤島`，其余对齐桌面 `rune` 语言包）。
- 本轮不运行本地 Gradle/工具链安装、不擅自 push、不修改 `.github/workflows/` 的触发与签名策略。

## 原生 vs 孤岛对照表

| 区域 | 原生模式（其余 48 主题） | 孤岛模式（`AppTheme.Islands`） |
| --- | --- | --- |
| 默认主题 / 存储 | 旧默认 `AppTheme.OpenCode` 仅作候选值；旧 raw 值不变 | 全新存储默认 `AppTheme.Islands`；默认明暗仍 `AppearanceColorScheme.System` |
| 手机抽屉宽度 | `min(maxWidth - 56.dp, 360.dp)` | `min(maxWidth * 0.89f, 390.dp)` |
| 抽屉顶栏 | 服务器标题（淡出）+ 搜索 pill 同屏，无额外手机关闭 X | 搜索态只显示搜索 pill；非搜索态标题 + 手机关闭 X（互斥） |
| 底部新建会话按钮 | `OpenCodeSurfaces` 填充 + 1dp 描边 + 阴影，`OpenCodeRadius.panel`（12dp），占位 spacer 布局 | `surfaceContainerHigh` 填充、无描边无阴影，`OpenCodeTheme.panelRadius`（14dp），`weight(1f)` 居中、Ellipsis |
| 顶栏/按钮安全门控 | `canCreate = !disconnected && !rejected && switchingTo == null` | 同左，两模式一致 |
| 项目树与分组 | 原生 Session List Project 三行预览 + Show All + Open Sessions；无 Hidden 分区 | 完整项目树仅属 Islands：列出已加载根会话/空项目/草稿；独立 Hidden 分区（`showHiddenSection=true`） |
| 项目标题行 | 项目色 chip（`projectGroupTint`）+ 0.22 背景 + 0.8 边框 + footnote 字体 | 文件夹图标 + headline 标题 + disclosure 展开/折叠语义 + `+` 按钮 |
| 会话行 | 项目瓷砖、项目色 rail（27dp 起始/2dp 宽，RTL 感知）、`rowFont`、`drawer-session-row-*` | 缩进 35dp 无瓷砖/无 rail、`body` 字体、`drawer-project-session-*`、尾部定位/置顶按钮（48dp 目标） |
| 隐藏行操作 | 原生搜索中可见；未新增 Hidden section | 无搜索时 Hidden 分区禁止移动置顶；搜索结果沿用 `canMovePin = !row.hidden || current.search.isNotEmpty()` 门控；完整项目树仅属 Islands，原生 Project 保留三行预览 + Show All |
| 多选与删除安全 | 保留 `archivedIDs` 过滤、隐藏根解析、`pendingDeleteIDs` 删除目标快照 | 同左；`clearSelectionPreservingPendingDelete()` 仅清 `ids` 保留快照 |
| 平板停靠侧栏 | 原版：无外距、1px 物理分隔线、原 `colors.canvas` 透传、16dp modal 圆角 | 外距/中缝 5dp、侧栏/主卡 14dp 圆角 + 1dp `colors.border` 描边、无 1px 分隔线、外层 `groupedCanvas` |
| 平板停靠卡片表面 | 原 `colors.canvas` 与颜色实例透传 | 侧栏 `LocalDockedIslandDrawer=true` → `drawerCanvas = OpenCodeSurfaces.color`；主卡稳定 `withCanvas(islandCardSurface)` + 局部 `MaterialTheme` |
| 圆角/形状 token | `OpenCodeShapes`；`panelRadius=OpenCodeRadius.panel`；`drawerCornerRadius=16dp`；`islandGap=0dp` | `OpenCodeIslandsShapes`（6/8/12/14/20dp）；`panelRadius=14dp`；`drawerCornerRadius=24dp`；`islandGap=5dp` |
| 配置/搜索状态 | `(serverID, isIslands=false, projectTree=false)` | `(serverID, isIslands=true, projectTree=!sessionListOn || grouping==Project)`；搜索不重置折叠，模式/树变化重置并回到顶部 |

## 浅/深色表面映射与防撞色设计

- 配色经一次性脚本精确复现 `ThemePaletteTests` 公式：WCAG 2.1 相对亮度/对比度、sRGB→OKLab/OKLCH、OKLab 混合、0.92 tone；全部断言通过后删除临时脚本。
- 浅色（Light）：
  - `canvas #FFFFFF`、`canvasWeak #F7F7F7`（→ `groupedCanvas` / `drawerCanvas #F7F7F7`）、`codeBand/userBubble #F3F5F8`、`surfaceStrong #E8ECF2`。
  - 文字 `text #17191C`、`bodyText #1F2329`、`textStrong #0B0D10`；边框 `#DDE2E9 / #C4CBD5`。
  - 选中/强调 `accent #2E5BDB`、`link #2E5BDB`、`selection #2E5BDB` 配 `onSelection #FFFFFF`（对比度 5.78:1）；`focusRing` 用 link 蓝。
  - `groupedCard`/`floating` 为 `#FFFFFF`。
- 深色（Dark）：
  - `canvas` 与 `canvasWeak #0F1012`（→ `groupedCanvas` / `drawerCanvas #0F1012`）。
  - 统一浮岛卡片面 `BrandPalette.islandsDarkCardSurface = #1B1C1F`：非高对比 `groupedCard`、`OpenCodeSurfaces.floating`、`toColorScheme().floatingSurface`、平板主卡 `withCanvas` 均使用该色；高对比 `groupedCard` 仍取 `surfaceStrong #333741`。
  - 防撞色：`userBubble #262A33`（偏冷蓝灰）与 `codeBand #22252B`（中性深灰）均明显区分于 `#1B1C1F`；`text #EEEEF1` / `bodyText #E2E4E9` / `textStrong #FFFFFF` 对 canvas、气泡、代码块及 `#1B1C1F` 均 ≥ 4.5:1。
  - 文字/主强调 `accent #94B6FF`、`link #7FA3FF`；`selection #3562E0`（`BrandPalette.islandsDarkSelection`）配 `onSelection #FFFFFF`（5.28:1）；`tertiaryText #9499A6`。
  - 对比度：`accent`/`primary`（Material `primary` 同 `accent`）对 `#1B1C1F` 8.43:1、高对比卡 `#333741` 5.89:1、`#0F1012` 9.42:1；`tertiaryText #9499A6` 对 `#1B1C1F` 5.98:1、`#0F1012` 6.68:1；高对比 `tertiaryText` 走 `textWeak #A0A3AD`（对 `#333741` 4.73:1）。
- Swatch 约束：light `swatchAccent #2E5BDB`（L≈0.5203），dark `swatchAccent #94B6FF`（L≈0.7795），两者均在测试要求区间；ring 与 canvas 步长 ≥ 0.14（light）/0.18（dark）。
- `OpenCodeColors.withCanvas(canvas)`：同 canvas 返回 `this`，否则新实例仅替换 `canvas`，保留所有语义字段、主题信息及私有 `bodyTextResolver`。

## 设置外观合并语言与主题

- `SettingsRootPage` 移除独立 Language `SettingsRow` 及其多余 `SettingsDivider`，保留 `SettingsPage.Language` 页面分发。
- `LanguageSettingsView.kt` 将 `rememberAppLanguage()` 提升为 `internal`（不改 `Locale.spokenName`）。
- `AppearanceSettingsView`：
  - 分组 1 `key="mode"`：保留 `AppearanceColorScheme` 分段控件。
  - 分组 2 `key="theme"`：保留原主题行（三点色板 + `appTheme.title` + 箭头 + `returnFocus.on(SettingsPage.Themes)`），其后新增 `SettingsDivider()` 与语言 `SettingsChoiceRow`：
    - `title = settings_language_title`
    - `value = currentLanguage?.nativeName ?: settings_language_system_default`
    - `modifier = returnFocus.on(SettingsPage.Language)`
    - `onClick = returnFocus.opened(SettingsPage.Language) + PagePushed(SettingsPage.Language)`
- `SessionsSettingsView`：`tree = OpenCodeTheme.isIslands && grouping == SessionListGrouping.Project`，原生模式不会因 Project 分组误隐藏 Open Sessions 开关与 footer。
- 单测（`feature/settings/.../ThemePaletteTests.kt`）：全新存储默认值、旧 raw value 解码与往返、从非 Islands 切换到 Islands 的持久化 + selection 触感、`themesMatching("islands")` 与经 `StringsClient` 覆盖的简中 `孤岛` / 繁中 `孤島` 匹配。

## 62 种非英文语言译名对齐

- `core/src/main/res/values/strings.xml` 新增 `core_theme_islands_title = Islands`。
- 62 个 `values-<qualifier>/strings.xml` 从 `packages/desktop/crates/opencode-i18n/locales/rune/<code>.json` 的 `rune.navigation.mode.islands` 读取；`zh-rCN=孤岛`、`zh-rTW=孤島`，不新增 `zh-rHK`。
- Android XML 转义单引号/双引号/`<`/`&`，保持原 CRLF 换行与缩进；`py -3 scripts/translations.py all` 退出码 0（62 languages，0 error；仅既有 `feature/session/values-da` 英文警告）。

## 单元测试清单

- `:core` `ThemePaletteTests`：49 主题顺序含 `islands` 第 3 位；`isIslands` 与默认 `ThemeSharedKeys.appTheme`；`islandsSurfaceRolesAndSelectionContrast`（浅/深 surface 精准色值、气泡/代码块与 `#1B1C1F` 区分、selection/onSelection ≥4.5:1）；`withCanvasReplacesOnlyCanvasAndPreservesResolver`（同色 assertSame，新色保留字段与 `bodyText(tone)` 默认/非默认返回）。
- `:feature:drawer` `DrawerPerfGateTests`：既有 Hidden 树断言显式 `showHiddenSection=true`；原生模式/关闭 Session List 无 Hidden 分区断言；`resolveDrawerSessionListOptions` 覆盖 `isIslands × sessionListOn × grouping × showsOpen` 全组合。
- `:feature:settings` `ThemePaletteTests`：见上节 4 项新增测试。

## 验收矩阵（构建完成后执行）

### 9 项基础验收

1. 新安装/清除存储后默认主题为 Islands（浅色 `#FFFFFF` 画布、`#F7F7F7` 分组底），默认明暗为 System。
2. 设置根页不再出现独立「语言」行；外观页依次为模式分段、主题行、分隔线、语言选择行（显示当前语言 nativeName 或 System Default）。
3. 进入语言子页并返回后 TalkBack 焦点回到语言行；语言切换沿用 Android per-app language。
4. 主题页搜索 `islands`、`孤岛`、`孤島` 均命中 Islands；选中 Islands 播放 selection 触感并持久化。
5. 手机抽屉宽度为 `min(宽*0.89, 390dp)`；搜索激活只显示搜索 pill，非搜索显示服务器标题 + 关闭 X。
6. 底部新建按钮为 `surfaceContainerHigh` 无边框无阴影、居中、weight 布局；断线/凭据拒绝/切换服务器时禁用且 TalkBack 读出禁用态。
7. 项目树可折叠展开、空项目显示空消息、草稿项目高亮；Hidden 分区分开；定位按钮滚动并请求 TalkBack 焦点；无搜索时 Hidden 分区隐藏行不可移动置顶，搜索结果中允许（`canMovePin = !row.hidden || current.search.isNotEmpty()`）；完整项目树仅属 Islands，原生 Project 保留三行预览 + Show All。
8. 多选批量操作过滤归档与隐藏根；多选后点击删除显示确认弹窗并只删除弹窗快照中的会话；切换主题/分组不会误删或漏删。
9. 平板停靠浮岛布局：外边距/中缝 5dp、侧栏与主卡 14dp 圆角、1dp 描边、无 1px 分隔线；LTR/RTL 镜像一致；安全区内容不被裁切。

### 3 项热切换回归

1. Islands ↔ OpenCode/TokyoNight 等其余 48 主题热切换：抽屉宽度、顶栏、新建按钮、项目树/分组（3 行预览 + Show All + Open Sessions）、项目瓷砖/rail/字体/标签与原生平板 1px 分隔线立即恢复；切回 Islands 恢复浮岛。多选态在配置变化时安全清空，删除弹窗若开着仍可按快照完成/取消。
2. 平板停靠深/浅色热切换：外层 `groupedCanvas`（`#F7F7F7`/`#0F1012`）与侧栏/主卡表面（`#FFFFFF`/`#1B1C1F`）即时更新；`movableContentOf` 会话不重建（草稿/滚动/展开状态保留），局部 `MaterialTheme` 的 background/surface 与 `LocalOpenCodeColors` 同步切换。
3. 树模式搜索开关与配置切换：开始/结束搜索不重置手动折叠/置顶/隐藏展开状态；切换 Project↔Date/None 或 Islands↔原生时列表回到顶部并清除过期 `locateID`/焦点请求；搜索态保持平铺无树。

### 深浅色平板实际背景取色

- 在平板横屏（≥840×480dp，含 1280×800dp 检查）分别用浅色、深色 Islands 测量实际渲染像素：
  - 浅色：外层/边距 `#F7F7F7`，侧栏卡与主卡 `#FFFFFF`，气泡/代码块 `#F3F5F8`（与卡片可辨）。
  - 深色：外层/边距 `#0F1012`，侧栏卡与主卡 `#1B1C1F`，气泡 `#262A33`、代码块 `#22252B`（均与卡片区分），选中态 `#3562E0` 配白字。
- 取不到预期值时先确认 `OpenCodeTheme.isIslands` 为 true、平板 docked 模式（`!modal`）与 `LocalDockedIslandDrawer` 提供范围。

## 双端 GitHub 云端编译与更新规范

- **目标分支与本地约束**：主仓与移动端实施/推送目标分支统一为 `main`；所有改动在推送到 `origin` 前必须先合并到各自的 `main` 分支；不安装重型编译工具链、不在本地运行 Gradle/桌面构建、不擅自 push、不擅自修改工作流触发与签名策略。本地只做非编译静态检查：`py -3 scripts/translations.py all`、色彩对比度验算、`git diff --check` 与仓库隔离检查。
- **桌面 Windows**（`MYOC` 仓库 `main`）：
  - 工作流 `.github/workflows/myoc-windows.yml`（710 行）；普通 `main` push 不触发，须手动 `workflow_dispatch`。
  - 默认 `publish_release = false`；版本留空生成 `0.0.1-dev.<7位短SHA>`，产物为 `MYOC-V<version>-Windows-x64.zip` 与同名 `.sha256`，artifact `MYOC-Windows-x64` 保留 5 天。
  - 正式发布需另行授权：仅在 `main` 设置 `publish_release = true`（需显式 `X.Y.Z` 版本）或推送 `vX.Y.Z` 标签，经受保护 `myoc-release` environment校验版本并发布 GitHub Releases。
- **手机 Android**（`mobile` 仓库 `main`）：按以下顺序执行，严格区分普通构建与正式发布：
  1. 本地只执行非编译静态检查：`py -3 scripts/translations.py all`、色彩对比度验算、`git diff --check`；推送前必须先将所有改动合并到 `main` 分支。
  2. 获授权后将目标提交推送至 `main`；普通 `main` 推送不自动触发 `ci.yml`。
  3. 手动触发 `.github/workflows/ci.yml`（`workflow_dispatch`）运行完整 Android 质量门禁：`scripts/check.sh` 覆盖 translations、全模块 `assembleDebug`、全模块 `lintDebug` 与全模块 `testDebugUnitTest`（包含 `:core:testDebugUnitTest`）；手动运行同时检查 `relay/`，不会发布 `dev-latest`（仅 `push` 到 `dev` 才发布）。
  4. 门禁通过后，对同一目标提交手动触发 `.github/workflows/myoc-android.yml`（默认 `publish_release = false`，`version` 留空自动生成 `0.0.1-dev.<7位短SHA>`）；该工作流运行 translations、`settings`/`drawer`/`app` 单测、`settings` lint 与 `assembleRelease`，产出 `MYOC-V<version>-Android-unsigned.apk` 为 artifact `MYOC-Android-unsigned`（保留 5 天），不直接运行 `:core:testDebugUnitTest`，且不发布 Release。
  5. 正式签名与 GitHub Release 发布须另行授权：在 `refs/heads/main` 以 `publish_release = true` + 递增 `X.Y.Z` 版本（或推送 `vX.Y.Z`/`android/vX.Y.Z` 标签），经受保护 `myoc-release` environment使用既定 keystore 自动签名并校验证书指纹，发布 `MYOC-V<version>-Android.apk` 与 `.sha256` 供应用内更新器检查更新；不擅自修改工作流签名与触发策略。
