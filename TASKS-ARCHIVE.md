# 任务记录归档

本文件保存 AGENTS.md「任务记录」中较早的历史任务（TASK-20261207-008 及更早），内容按原样迁移，未删改。
新任务仍记录在 AGENTS.md；需要追溯旧决策、验证范围或已知边界时查阅本文件。

### TASK-20261207-008 — 进出「全部主题」免重复加载与 DOM 复用

- 状态：ready-for-human
- 根因：① `js/eagleBridge.js` 非强制素材缓存仅 10 秒，大库（7 万视频）进出仓库或切换主题时频繁阻塞在 `eagle.item.getAll()` 并反复重建 7 万条 `pathMap`/`byId`；② `js/warehouse.js` `open()` 每次等待 `Bridge.refreshPathMap()` 且调用 `renderCards()` 执行 `grid.replaceChildren()` 清空重建全部主题卡片与封面，即使清单 `_fingerprint` 与筛选条件未变；③ `js/warehouse.js` `load()` 原地 hydrate `data.entries` 且往返同一未变更主题时仍重复读盘与重建 `#results`。
- 修改：`js/eagleBridge.js` 将非强制视频缓存 TTL 提升至 3 分钟（显式索引/新素材检查/清理/手动刷新仍强制重读），同步维护 `idMap` 与 `cacheVersion` 并暴露 `cachedPathMap()`/`cachedIdMap()`/`cacheVersion()`，同批素材免重复构建 Map；`js/search.js` `loadResults()` 直接复用 `Bridge.cachedIdMap()`；`js/warehouseCards.js` 新增基于清单 `_fingerprint`、分类/筛选/视图的渲染签名与 `reuse()`，未变更时保留现有 `#warehouse-grid` 卡片与已加载封面并恢复滚动位置（`clearSelection` 同步清卡片选中态）；`js/warehouse.js` `open()` 优先复用已温热 `Bridge` 映射并保留同集合滚动位置，命中 `cards.reuse()` 时不重建 DOM；`load()` 往返同一未变更且 `Bridge.cacheVersion()` 未变动的主题时直接切回并恢复滚动位置，加载其他主题则 hydrate 到非 getter 浅拷贝以保持 `data.entries` 懒加载。同步 `docs/contracts/warehouse.md`、`tests/libraryIdentity.test.js` 与 `tests/smoke/warehouse.js`。
- 验证：全部 `js/*.js` 与 `tests/smoke/warehouse.js` 语法检查、全量 36 组插件单元测试（含 `tests/libraryIdentity.test.js` 缓存复用回归）、Edge 无头浏览器冒烟（`smoke:selection` 含侧栏「全部主题」与「返回仓库」DOM 复用及同主题复用回归、`smoke:batch`、`smoke:projects`、`smoke:layout`、`smoke:preview`）及 `git diff --check` 全部通过。未在真实 Eagle 窗口中重载验收。

### TASK-20261207-007 — 仓库批量更新共享检索与后台原子提交

- 状态：ready-for-human
- 修改：Lance 按列读取并自适应缓存，文本批量接口共用索引与请求内显存快照，按原主题编码与评分形状保留 FP16 精度。仓库固定本轮素材、索引与范围快照，后台线程逐主题对比、暂存，确认后对所选主题校验版本并一次提交清单和备份。旧服务降级逐条重放。索引 revision 未覆盖全部外部输入，继续按实际配方重算。
- 宿主兼容修复：Eagle 渲染进程的 V8 平台拒绝创建 Worker，改用同一个 `Eagle.exe` 的独立 Node 后台进程执行仓库任务。使用本机 Eagle 可执行文件与临时仓库验证紧凑结果、范围、逐主题冲突隔离、单份备份、临时文件清理及仓库包导出，Edge 批量更新冒烟通过。当前 Eagle 插件窗口待重载验收。
- 黑屏根因与修复：解析 6 份 Crashpad 转储的 `MemoryInfoListStream` 与线程栈，确认无第三方注入 DLL，主线程与后台 GC 线程均会在 V8 Sandbox 64 KiB 子空间释放区间后尝试 `VirtualFree(..., MEM_RELEASE | MEM_COALESCE_PLACEHOLDERS)` 合并紧邻的已提交尾块时触发 `ERROR_INVALID_ADDRESS (487)`（早期大对象未移出 IPC 时为 `14,016 KiB + 2,624 KiB = 16,640 KiB`，移出后 5 份全为 `128 KiB + 64 KiB = 192 KiB`）。对应唯一超过 64 KiB 的渲染进程 IPC 负载为视觉主题「黑白复古动画」`96,886 B`（`v8.serialize` 97,436 B → 64 KiB 对齐 128 KiB）在 `child_process.fork(..., { serialization: 'advanced' })` 中触发 `v8.serialize()` 缩容。`js/archiveStore.js` 将 Electron 渲染进程子进程改用 `serialization: 'json'`（去掉 `workerData` 中的空 `Map` 并兼容 `scopes` 数组序列化），新增 `batchSession.loadRecipe()` 将配方读取、`image_base64` 请求回填与 `reviewFile`/`reviewCompact` 配方复用全部留在子进程内；`js/warehouseUpdates.js` 批更新不再在渲染进程读取或回传大体积 `image_base64`。
- 批更新后浏览卡顿/灰屏内存峰值修复：实机重载后「全部更新」已零崩溃原子提交 34 个主题，但提交后渲染进程浏览阶段曾飙至 611 MB RAM / 118.5s CPU 并出现合成层失联灰屏。定位两处渲染进程 230 MB 级大 JSON 峰值：① `js/warehouseCards.js` 可见卡片并发 `hydrateEntry(['cover','matches'])` 读取并常驻全部 `matches` 仅为了取首帧封面；② `js/topicRelations.js` 在渲染进程逐主题读取/校验/解析全部 39 个主题（230 MB / 293,841 片段），触发 837.6 MB 峰值 RSS、769.5 MB 堆内存及 357 ms 主线程阻塞。修复：`js/archiveStore.js` 在 `summary` 持久化首条封面信息 `coverMatch` 并新增 `readCoverMatchAsync`（旧清单仅 `fs.promises.open` 读取前 8 KiB 解析首元素，不驻留 `matches`）；`js/warehouseCards.js` 改为 6 并发仅读 `['cover']` + `readCoverMatchAsync`；`js/archiveStore.js` 与 `js/archiveWorker.js` 新增后台进程 `membershipIndex()` / `membershipIndexAsync({ signal })`（按视频分组压缩，支持取消），`js/topicRelations.js` 消费紧凑归属表（旧环境回退逐主题临时对象构建不驻留）且 `showCompare` 仅按需临时加载所选两主题；`previewMissingVideos` 改用临时对象避免驻留。39 主题实测：封面扫描 15 ms / +0.6 MB 堆且 39 项全保懒加载；归属索引压缩至 4.93 MB，渲染进程加载 78 ms、主线程最大阻塞 29 ms、GC 后常驻 29.0 MB 堆 / 76.2 MB RSS，773 条跨主题抽样反查 0 偏差。已清理早期崩溃遗留 `warehouse/.batch-j7zpxs`。同步 `docs/contracts/warehouse.md` 与 `tests/warehouseResources.test.js`、`tests/archiveStoreWorker.test.js`。
- 实测：100,587 个场景、356,040 条向量、39 个主题中 35 个有配方。按本地 Eagle 元数据还原范围，旧 5006 以本机 HTTP 逐条请求用时 162.03 秒、540.27 MB，新实现以隔离 Flask 客户端冷缓存 14.72 秒、热缓存 10.50 秒、gzip 5.88 MB。34 个文本主题的片段、相似度、代表帧及排序与旧服务一致，视觉主题返回结果一致。真实仓库副本对比与暂存 11.65 秒，确认后 34 个主题原子写入 51 毫秒，新增一份备份。
- 验证：后端 108 项定向测试、插件单测、Edge 批量更新及文件夹范围冒烟通过。整轮仍高于 2～6 秒目标，实际 Eagle 窗口和端到端耗时待重载后验收。

### TASK-20261207-006 — 侧栏项目搜索缓存限 5 条与项目页按类别聚合

- 状态：ready-for-human
- 目标：侧边栏每个剪辑项目下「搜索缓存」单次最多展示 5 条；项目工作区「搜索缓存」Tab 按类别聚合，避免剪贴板图片刷屏掩盖其他搜索。
- 修改：`js/warehouseNavigation.js` 将侧栏项目搜索缓存限制为最多 5 条（`SIDEBAR_CACHE_LIMIT = 5`），超出时渲染「查看全部缓存（+N）」入口并跳转至项目工作区「搜索缓存」Tab，同时按文本/图片/置顶区分侧栏图标；`js/editProjects.js` 新增 `cacheCategory()`（区分 `文本搜索`、`画面找相似`、`接续画面`、`混合检索`、`样例 / 参考池`、`时序检索`、`剪贴板图片`、`其他检索`）与 `renderProjectSearchList()`，顶部提供类别筛选胶囊，总览按 `已置顶` + 各类别折叠分组（多分组时每组默认展示前 3 条并支持行内「展开其余 N 条 / 收起」），含 `image_base64` 的剪贴板与画面记录行内附缩略图预览；同步 `css/style.css`、`docs/contracts/warehouse.md` 与 `tests/smoke/editProjects.js`。
- 验证：`js/warehouseNavigation.js`、`js/editProjects.js`、`tests/smoke/editProjects.js` 语法检查，Edge 无头浏览器 `smoke:projects` 与 `smoke:theme` 冒烟测试、浅/深色实景截图核对及 `git diff --check` 全部通过。未在真实 Eagle 窗口中重载验收。

### TASK-20261207-005 — 精简模型管理和视觉搜索设置文案

- 模型卡片直接显示用途和状态，操作简化为「下载」「删除」。检索模型下拉使用易读名称，视觉搜索设置明确最低相似度、与最高分的最大差值及片段评分方式。
- 验证：设置脚本语法、模型列表单测、Flask 客户端的六条模型清单以及差异检查通过。未重载 Eagle 或重启搜索服务。

### TASK-20261207-004 — 整理设置页「库工具与维护」

- 状态：ready-for-human
- 素材库、索引、服务诊断和搜索评测按行分组。索引重建和离线导入导出说明默认折叠，建索引参数区的提示补充新入口。评测记录开关与评测汇总相邻，窄窗分组标题放在操作上方。
- 验证：Edge 的设置、扩展功能冒烟测试通过。检查了浅色与深色窄窗布局、键盘展开收起和索引覆盖清单入口。未在 Eagle 宿主重载。

### TASK-20261207-003 — 剪辑项目置顶「全部」与空结果项目限制快捷切换

- 状态：ready-for-human
- 目标：在侧栏「剪辑项目」顶部默认置顶「全部」（不限文件夹），并在组合筛选无结果且由当前项目限制导致时，于提示下方提供「切换至全部」和「调整项目范围」两个快捷选项。
- 修改：`js/warehouseNavigation.js` 在「剪辑项目」列表首位固定渲染「全部」（`#project-nav-all`），无激活项目时高亮显示蓝点；`js/editProjects.js` 新增 `switchToAll()` 与 `openScopeDialog()`，支持在不清空当前搜索/主题视图的情况下退出项目并重置范围为整个库（关闭跟随与额外排除），同步用于上下文条「退出项目」；`js/search.js` 在空结果渲染时校验去除当前项目范围或默认筛选后是否仍有片段，确属项目限制时展示项目原因、可恢复片段数及「切换至全部」「调整项目范围」两个按钮，叠加其他非项目筛选导致无结果时不误判；同步 `css/style.css`（`.empty-state-actions` 开启 `pointer-events: auto` 及「全部」网格图标/激活态）、`docs/contracts/warehouse.md` 与 `tests/smoke/editProjects.js`。
- 验证：`js/editProjects.js`、`js/warehouseNavigation.js`、`js/search.js`、`tests/smoke/editProjects.js` 语法检查，定向单元测试（`ui`/`dedupFiles`/`searchReliability`/`scopeSelection`/`searchRecipe`），Edge 无头浏览器冒烟（`PROJECTS`/`SCOPE`/`SESSION_SCOPE`/`FILTER`）及 `git diff --check` 全部通过。未在真实 Eagle 窗口中重载验收。

### TASK-20261207-002 — 点 X 关窗后后台 Python 保留 30 秒再优雅退出

- 状态：ready-for-human
- 根因：Eagle 4.0 普通窗口模式点右上角 `X` 时直接销毁插件渲染进程（`manifest.json` 的 `keepAlive` 未保活窗口），导致 `onPluginBeforeExit`/`beforeunload` 立即关闭管道、进程退出触发 stdin EOF，后端收到 EOF 后立即退出，无法保留 30 秒。
- 修改：后端 `eagle_lifecycle.py` 新增 `PluginLifecycle` 宽限状态机（`--plugin-grace-seconds`），在 stdin 关闭、窗口 `detach` 或绑定渲染进程退出后保留 Python 服务与模型 30 秒，30 秒内新窗口可通过受控制凭据保护的 `POST /api/v1/lifecycle/attach` 取消倒计时并改绑新渲染进程 PID；到期无窗口附着时先取消排队/活动索引（最多 15 秒收尾），再温和 `terminate` 子进程并等待最多 3 秒后清理残留退出；Eagle 主进程退出仍取消宽限期立即收尾；非 `--plugin-stdin` 启动的共享/手动服务返回 `managed: false` 不受影响。`maintenance.py` 与 `text_search.py` 在 `search-service.lock` 冲突时返回退出码 42。插件 `js/api.js`、`js/service.js`、`js/plugin.js` 改用 `--plugin-grace-seconds 30`，`onPluginBeforeExit`/`beforeunload` 改为非强杀卸载通知（`keepalive` detach + 关闭管道交由后端计时），重连自动 `attach`，遇 409 收尾等待旧进程退出再拉起、遇 42 等待冷启动实例就绪。同步 `docs/contracts/index-service.md` 与后端 `AGENT.md`。
- 验证：全部 `js/*.js` 语法检查、插件 `reliability`/`serviceControl`/`indexRetry` 单测、后端 `py_compile` + `tests.test_eagle_lifecycle`/`tests.test_local_control`/`tests.test_api_v1`（54 项）、Windows 真实命名管道子进程宽限期隔离验证及 `git diff --check` 通过。需在 Eagle 中重启 5006 服务并重载插件后做真实点 X 关窗 30 秒验收。

### TASK-20261207-001 — 索引任务瘦身与源文件缺失提示

- 任务主文件仅存摘要。逐文件异常和小批路径按任务存储。插件轮询使用摘要接口，历史详情按异常优先级显示至多 500 项。
- 侧栏与索引覆盖清单区分新视频未索引和源文件缺失。自动索引按新视频或索引失效路径触发。
- 验证：后端 55 个用例、插件 5 组定向用例和修改脚本的语法检查通过。519 MiB 的真实历史副本约 8.2 秒迁移至 32,487 字节，冷读 1.25 毫秒。真实 Eagle 提交 70,034 项增量任务并轮询至完成，结果为已索引 69,287、跳过 742、失败 1、源文件缺失 4。5006 重启加载最终代码后，终态摘要为 920 字节。
- 性能边界：真实路径副本的任务提交函数约 23 毫秒。Flask 测试客户端的完整 POST 在单路径列表及同时携带等长运镜列表时分别约 116 和 192 毫秒。

### TASK-20261206-001 — 前端视觉与排版统一

- 状态：ready-for-human
- 目标：按用户选择，以中等幅度优化视觉与排版：界面观感、间距、深浅色一致和信息层级。
- 修改：仅 `css/style.css` 及两处 JS 内联色。新增 `--accent-fg`、`--danger-text`，强调色或危险色作文字时统一使用这两个变量（深色分别提亮为 #5eaaf5、#ff6b62）。`--link` 改指向 `--accent-fg`，深色 `--accent-soft` 改与主色同色相。去掉未定义的 `--surface`。合并重复的 `.tag-chip`，修复悬停时浅蓝底配灰字。按钮补充颜色过渡；`.toast.error` 原先不可见，现显示红色左边线。
- 版面：设置页标签改为与项目工作区一致的下划线样式（`:is(.settings-tabs, .project-tabs)`）。筛选弹层中运镜两个下拉框各占半行，「分析运镜 / 分析指定范围 / 还原排序和筛选」改回填充按钮，原先在菜单内显示为透明文字。项目工作区去掉描边卡片，改为灰底分区，内部控件用白底；缓存和主题行改为悬停高亮，参考池卡片与结果卡片同款，移除按钮悬停时才显示。项目标题字号与仓库页统一。侧栏空提示缩小，分类行间距统一。修复 `.settings-group` 内输入框因选择器优先级不足而没有白底的问题。
- 验证：`js/search.js`、`js/scopeController.js` 语法检查及 `git diff --check` 通过。Edge 冒烟 PROJECTS、SCOPE、SESSION_SCOPE、FILTER、THEME、SETTINGS、EXTENSIONS 七个分段全部通过。夹具已截取改动前后浅/深色的搜索、筛选、预览、项目页、仓库和设置截图对比。未在真实 Eagle 中重载验收。
- 预览区整理（用户反馈顶部预览「淡和乱」）：顶部预览为白底，按钮原用白底加投影，几乎看不出边界。现在按钮外观由 `--pv-btn-*` 变量按布局切换：侧栏保持白底轻投影，顶部改为灰色填充。「以片找同色 / 从画面取色」、文件夹胶囊、「⋯」、标签统一为 28px 高、12px 字。DOM 顺序调整为时间线 → 找相似工具行 → 颜色工具 → 底部操作行，时间线改为 8px 细条。顶部预览中逐帧箭头与操作按钮同行并在内部换行；侧栏布局不变。补跑 Edge 冒烟 PREVIEW、LAYOUT、PROJECTS、THEME 分段。

### TASK-20261205-001 — AI 工作区风格剪辑项目与搜索缓存重构

- 状态：ready-for-human
- 目标：重构侧边栏「搜索仓库」与「剪辑项目」UI 逻辑，取消模态大弹窗，改为类似 AI Projects 的左侧项目树 + 独立项目工作区主页。
- 修改：`js/editProjects.js` 新增项目级持久化搜索缓存（`projects/<hash>-cache/<searchId>.json`，最多 30 条非置顶、支持秒开回看/置顶/改名/重搜/删除）、默认筛选偏好（最短时长/最低美学分/每素材上限/隐藏相同文件）、主题分镜顺序调整、参考池可视化（支持移出与以参考池找相似）及整项目/参考池 FCP7 XML 粗剪时间线导出。`js/warehouseNavigation.js` 将侧边栏拆分为「剪辑项目」与「公共主题库」两区，项目文件夹可展开查看「已保存主题」与「搜索缓存」，归属项目的无分类主题不再重复堆在公共「未分类」中。`index.html`、`css/style.css`、`js/warehouse.js`、`js/warehouseCards.js`、`js/scopeController.js` 移除旧 `#project-open` 与 `#project-dialog`，新增 `#project-page` 工作区主页（4 个 Tab：搜索缓存/项目主题/灵感镜头/参考池）、搜索页 `#project-context-bar` 上下文条以及公共仓库右键「复制到项目」。同步 `docs/contracts/warehouse.md` 与 `tests/smoke/editProjects.js`。
- 验证：全部 `js/*.js` 语法检查通过；Edge 无头浏览器 `PROJECTS`、`SCOPE`、`SESSION_SCOPE`、`FILTER` 四个冒烟分段全部通过；`git diff --check` 通过。尚未在真实 Eagle 窗口中重载验收。
- 回归修复：缓存重搜使用原检索条件并刷新原条目，置顶与 30 条非置顶额度独立。快照回看恢复视图、筛选和选色结果。参考池相似搜索走可重放的反馈检索，移出项不会因普通预览或拖出恢复，导出使用源帧率。公共「未分类」列表与批量更新排除项目主题，项目主页的一次性全库开关保留当前搜索输入。

### TASK-20261204-001 — 顶栏颜色搜索

- 搜索和主题卡片移除色点行。顶栏「颜色」支持色相条、饱和度／亮度面板、常用色和 HEX 输入，可清除单独的颜色条件或扩大搜索范围。
- Edge 项目工具分段通过，覆盖卡片无色点、常用色筛空、面板取色、HEX 命中、清除恢复和停帧取色同步。尚未在真实 Eagle 窗口中重载检查。

### TASK-20261203-001 — 剪辑项目、灵感与镜头比较

- 状态：ready-for-human
- 审查修复：停帧取色限制到有效像素，缩略图复用采样画布。颜色与运镜只在同批结果叠加。灵感范围随结果切换，预览与拖拽合并保存。Edge 项目和会话范围分段通过，覆盖取色边界、急慢推互排、文件夹外候选、返回灵感及手动应用范围；临时项目 JSON 验证换库刷写隔离。
- 新增项目独立主题、范围、浏览与拖拽信号、关联灵感抽取；快捷轨按库共享近期文件夹计数。片段卡片支持 Ctrl＋滚轮缩放、Lab 色板和范围内同色搜索；可用停帧、锚定词与最多 300 个缓存缩略图重排构图。
- 运镜按镜头头尾分别缓存，当前列表默认一次最多分析 300 个缺数据镜头，支持选中项、文件夹、方向和强度。新增入库范围按此版本首次打开素材库的时间和 importedAt 确定，旧索引保持原格式。
- Edge 项目与范围分段、搜索和索引定向单测，以及后端临时 Lance、合成运动与 DINOv3 缓存图验证通过。未重载 Eagle，真实素材的主观排序及复杂运镜准确率待验收。

### TASK-20261202-001 — 搜索、仓库与时间线优化

- 状态：ready-for-human
- 完成异步文件去重、仓库清单读取与备份扫描，拆分缩略图、详情、范围和浏览器测试模块；设置分组、剪辑快捷键和评测分组已更新。
- 混合帧率时间线按累计位置取整，支持帧率选择、音轨探测、前后余量和评分标记。61 段回归样例导出 775 帧；以临时生成的无声和立体声媒体通过导出入口核对音轨、边界与标记。
- 时间线修复未知时长时后余量被截断的问题。定向回归覆盖同源多段正反顺序、缺少项目路径时使用系统 ffprobe，以及无 Eagle 的浏览器下载。
- 15 个定向单元测试文件及 8 个 Edge 分段通过，覆盖设置、范围、布局、结果选择、扩展、连续收录、预览与异步去重。真实大库耗时及剪辑软件导入待验收。

### TASK-20261201-001 — 插件代码审查与搜索副本修复

- 状态：ready-for-human
- 搜索前后端按不同镜头分配名额，同时返回入选镜头的实际副本。按文件夹、标签筛选和取消隐藏可取回副本；修复采样区之外内容不同的误判，以及 MP4 封装头大小不同的漏判。VideoJev 按实际命中帧评分，同请求内相同 JPEG 复用推理。
- 主题封面和编辑器删除使用版本校验，人工收录或移除使旧新素材计数失效。整理素材时保留路径映射，预览和排除使用最新归属。时间线与比较预览修复 UNC 及特殊字符路径。
- 索引提交和失败项重试固定原请求；关闭自动索引或窗口会放弃尚未发送的自动提交。任务待确认期间保护服务端口。设置页保留离线模型和用户现场选择，重启失败显示实际状态。
- 验证：76 个 JavaScript 文件语法、11 个插件定向单测文件、19 个后端用例、Edge 设置与文件夹范围两个分段，以及本地和 UNC 时间线 XML 生成检查通过。5006 当时未监听，未启动真实 Eagle、运行模型或写入真实素材。真实大库首次完整校验耗时和剪辑软件导入尚未验收。

### TASK-20261127-003 — 预览区所在文件夹胶囊与排版优化

- 状态：ready-for-human
- 目标：将预览区「打开所在文件夹」改为显示该素材实际所属的文件夹名称（多归属全部列出），把「排除该子文件夹」改为每个文件夹名后的 `×` 按钮，并支持一次排除该素材所在的全部文件夹，同时精简顶部预览区排版。
- 修改：`js/eagleBridge.js` 新增缓存的 `itemFolders(item)` 返回各最小子文件夹名称与路径，并扩展 `locateInEagle(itemIds, preferredFolderId)` 支持打开指定文件夹；`index.html`、`js/search.js`、`js/plugin.js` 与 `css/style.css` 将逐帧箭头与「以当前帧找相似 / 找接续画面 / 更多这类」合入 `.preview-toolbar` 同一行，下方操作行以 `#preview-folders` 渲染各文件夹胶囊（点击打开对应文件夹、末尾 `×` 排除该文件夹，归属多个文件夹时提供「排除全部」），并在「整理所选 → 排除最小子文件夹」多文件夹弹窗内同步增加「排除全部」选项。同步 `docs/contracts/ui-preview.md`。
- 验证：`node --check`（`js/eagleBridge.js`、`js/search.js`、`js/plugin.js`）、`tests/eagleBridge.test.js`、`tests/searchReliability.test.js`、`tests/dedupFiles.test.js` 及 `git diff --check` 通过。未在真实 Eagle 宿主中重载验收。

### TASK-20261127-002 — 结果筛选新增「隐藏相同文件」去重

- 状态：ready-for-human
- 目标：同一视频文件分别导入 Eagle 不同文件夹形成独立素材副本时，在搜索与主题结果内支持按文件内容去重。
- 修改：筛选弹层「结果内筛选」新增 `result-dedup-files`（「隐藏相同文件」，默认开启，随会话与主题浏览位置保存并受清除筛选恢复默认）。`js/search.js` 对当前候选中字节大小相同或宽高与时长相同的不同路径计算 SHA-256 内容指纹（MP4/MOV 跳过封装头直接校验最大 `mdat` 媒体流，避免仅 `moov` 时间戳不同导致漏判；≤256KB 全量，更大文件取首/中/尾各 64KB + 长度，按路径与 mtime 缓存），跨副本重叠镜头按原相似度仅保留高分项，同视频非重叠镜头保留，且与 `videoLimit` 共用内容指纹分组。后端新增 `A_coreUtils/search/file_dedup.py`，在视觉/混合/反馈/时序检索的 `top_k` 截断前及文本精搜（VideoJev/MiniRerank）的 `rerank_top_k` 截断前默认执行同文件流式去重，不减少单次搜索上限。同步 `js/warehouse.js`、`index.html`、`css/style.css` 及 `docs/contracts/search.md`。
- 验证：`node --check`（`js/search.js`、`js/warehouse.js`）、新增 `tests/dedupFiles.test.js`、`tests/searchReliability.test.js` 与 `git diff --check` 通过。未在真实 Eagle 宿主中重载验收。

### TASK-20261127-001 — VideoJev 精搜与美学评分

- 三种索引选帧模式记录绝对帧号，旧索引保留回退。精搜使用命中帧；美学分支持随搜或对勾选片段单独评估，可随主题保存。
- RTX 3070 Ti Laptop 8GB 在旧索引上完成真实 2B 推理。随搜与按需接口对同一帧均返回 64.19。Edge 定向冒烟覆盖勾选评分、徽标、排序、筛选与主题保存。Eagle 宿主里的交互与真实库导入尚未验收。

### TASK-20261125-001 — 视频语义搜索按开窗启动

- 普通窗口插件按需加载。Eagle 的 `onPluginShow` 或可见窗口收到的 `onPluginRun` 触发服务启动，关窗后 30 秒内重开可复用模型。
- 首次开窗卡在加载状态时，控制台显示插件环境未暴露 `ipcRenderer`。修复后在 Eagle 中绕过脚本缓存重载，确认 5006 由插件拉起、健康检查成功、状态灯转绿。索引重试和服务控制单测通过，仓库定向冒烟覆盖隐藏运行和首次开窗的启动去重。

### TASK-20261119-001 — 记住搜索范围并修复索引任务列表超时

- 首次使用整个库并关闭跟随。按素材库保存最近选择，重新打开时恢复；清除筛选将整个库存为最新选择。
- 索引恢复、提交检查和历史列表请求摘要；逐文件结果在展开任务时读取。后台恢复失败不再覆盖侧栏索引覆盖提示。
- 范围选择、接口及索引重试定向检查见本次交付。后端 Flask 隔离验证用实际历史得到约 19 KB 的任务摘要，冷读约 7.3 秒。完整后端单测启动时 PyArrow 原生导入崩溃；需要在当前索引任务结束后重载 Eagle 插件与 5006 服务并验收。

### TASK-20261118-001 — 插件整体审查与定向优化

- 状态：ready-for-human
- 后续三项：新素材检查一次整理导入时间，按各主题更新时间取候选；跟随轮询复用选中快照并让手动范围操作优先；离线评测新增按固定查询配对的 `--compare` 入口和接续参考样例。warehouseNewMaterials、scopeSelection、evaluation 定向测试通过，命令行读取两份未执行模板得到 30 对查询、0 对可评分。未进行真实素材测评。
- 范围：整库不限时间的范围解析跳过素材枚举，递归文件夹查询按 8 个分批去重；服务按端口复用尚在加载的自启动进程，真正退出立即释放；人工评测标注绑定搜索结果会话，遇到不兼容的评测文件保留原件并提示。
- 验证：修复 reliability 和 indexRetry 过期夹具。运行 eagleBridge、searchRecipe、reliability、indexRetry、serviceControl、searchReliability、evaluation 单元文件；覆盖冷启动隐藏重开、文件夹批次与去重、主题与搜索标注隔离。未启动真实 Eagle 或 Python 后端，未运行真实素材测评。

### TASK-20261115-001 — 固定范围与实时跟随 Eagle 选中拆分，定位勾选

- 状态：ready-for-human
- 目标：筛选弹层范围控件更醒目美观；实时跟随 Eagle 选中文件夹作为独立功能且默认开启，固定范围（整库/指定/排除）另行选择；「加入 Eagle 当前选中文件夹」换位置，点击后展开、勾选并把该文件夹滚到树中间。
- 过程：首版把跟随做成默认范围模式并给按钮加大阴影，用户反馈按钮丑且两者应为不同功能（跟随是实时改变，选择范围是固定），改为现方案。
- 修改：新增会话字段 scopeFollow（默认 true，不持久化），SearchRecipe.scopeFromConfig 统一计算：跟随开启且有选中项时覆盖固定范围，否则用固定范围，另排除均生效。plugin.js 窗口可见时每1.5秒及获得焦点读取选中项，变化即重算本地筛选（搜索中跳过）；打开/换库/清除筛选恢复整库加跟随；弹窗应用指定/排除自动关闭跟随；跟随开启时右键排除记为另排除。弹窗去掉跟随单选，定位按钮移到文件夹树上方工具行，排除模式下保留排除，定位行高亮居中。筛选弹层「范围」改为标签列＋与下拉框同宽的按钮（轻阴影、右箭头，被跟随覆盖时变淡），下方为跟随复选框与当前跟随文件夹。README、search 契约同步。smoke 夹具补 Service.resume/suspend 与 onPluginHide 桩（TASK-20261114-001 遗留），getSelected 默认空选择；SCOPE 分段新增实时跟随切换、定位居中断言，SESSION_SCOPE 先关跟随再测排除。
- 验证：修改 JS node --check；scopeSelection/folderTree/searchRecipe/ui 单元通过；Edge headless SCOPE、SESSION_SCOPE、FILTER、EXTENSIONS、THEME 分段通过，截图核对深色筛选弹层与范围弹窗。reliability、indexRetry 单元因 TASK-20261114-001 的 service/onPluginHide 改动缺测试桩失败，本任务未处理。
- 边界：未在真实 Eagle 中重载验收，轮询 eagle.folder.getSelected 的开销与选中变化在大库上的重算耗时未实测（只在选中变化时读取全库素材清单）。浅色筛选弹层未截图。未提交或推送。

### TASK-20261114-001 — 关闭检索插件后释放 Python 后台

- 状态：ready-for-human
- 目标：按用户要求，关闭视频语义搜索窗口或 Eagle AI 搜索设置面板后退出对应 Python 模型服务，重开按需加载。
- 后续调整：旧文本搜索关窗后保留模型30秒，期间重开取消释放；超时才关闭管道并沿用最多15秒收尾。重复隐藏不延长倒计时，真正退出/重载仍立即清理。仅语法和静态差异核对，未启动或重载插件。
- 搜索启动修复与实测：原生线程栈确认 OpenBLAS 初始化的 PeekNamedPipe 被后台同步读管道阻塞；将 Python/ReadFile 阻塞读取改为每200毫秒 PeekNamedPipe 查询，保留原关闭收尾逻辑。用户授权后确认插件重开已加载修复，FG-CLIP2 在 CUDA 上加载并预热完成，5006 health 成功且插件连接灯为绿色；Python AST、UTF-8无BOM及差异检查通过。未触发实际搜索或建索引，30秒关窗释放链路未另做实测；本聊天操控运行时已释放，未发现残留 codex-computer-use.exe。
- 修改：搜索 service/plugin 接入 Hide、BeforeExit 和 unload，专用 stdin 管道 EOF 通知后端取消索引、最多15秒收尾退出；关闭时暂停自动索引及轮询，快速关开等待旧进程结束。后端 eagle_lifecycle 保留主进程句柄兜底，不强杀其他消费者启动的共享实例。AI 搜索安装目录的 api-server/python-server/server 接入最后一个面板 SSE 断开后3秒释放、串行重开恢复、正常关闭先停止同步并沿用数据库 shutdown，超时及 renderer 异常由管道兜底。
- 验证：4份 JavaScript 语法、3份 Python AST、UTF-8无BOM、相关 diff 检查通过；text_search.py 与本轮修改前备份对比确认仅增加管道选项，保留原有修改。未运行测试、启动/重启服务或操作宿主；关闭再打开的实际行为待插件重载后验收。目前两个模型后台均未重启，视频压缩监督器仍 running。
- 边界：当前驻留的旧 renderer 尚未加载本轮源码，需下次重载插件生效。AI 搜索为本机安装文件修改，商店更新可能覆盖；原文件备份在系统临时目录 eagle-lifecycle-before-20261114。未提交或推送。

### TASK-20261106-005 — 景别识别迁为独立 Eagle 插件

- 状态：ready-for-human
- 目标：用户不希望继续向语义搜索增加模型，明确选择独立Eagle插件，对选中素材或文件夹批量景别识别并打tag。
- 交付：`D:\景别识别器`，独立manifest/界面/Node批次进程/Python推理。所选素材与所选文件夹两种范围，文件夹递归逐ID查询并去重；默认跳过已有景别标签，未知不写入，成功按最新tags合并`景别:*`。显示进度、失败/待确认/未处理，可停止。换库和迟到响应保护，保存前核对库/ID/路径/文件指纹。
- 资源：4.7-1B模型与专用runtime已从后端迁至新插件目录；每批只加载一次，完成/停止/窗口卸载退出Python，Windows父进程句柄监视覆盖渲染进程退出。只复用本机既有便携Python/PyTorch基础环境，可在运行设置改路径；独立模型和运行依赖准备工具为tools/prepare_model.py。无搜索服务依赖，无磁盘推理/缩略图缓存或视频副本。
- 撤回：TASK-004新增的搜索插件4.7接线、后端native_shot_service、索引互斥及4.7适配已通过定点patch撤下，后端源码与原HEAD一致；原有经典片段分析沿用原入口。旧任务记录仅保留历史过程，当前交付以本项为准。
- 验证：新插件JS语法、Python AST、manifest解析、UTF-8无BOM检查通过；两个既有真实样本通过标准输入同批识别，只有一次ready，两项均返回特写，进程正常退出。Edge无头浏览器仅静态渲染检查820×650浅色、640×560深色，未执行Eagle业务脚本；独立只读复核修正manifest图标为Eagle支持的PNG。未新增/运行测试套件。
- 边界：尚需在Eagle开发者菜单导入新目录，宿主真实批量写标签及大文件夹完整性未实测；未修改真实素材标签/主题/索引。基础Python路径仍指向已有后端便携环境，模型本身不常驻。长视频/4K/VFR及识别准确率边界沿用新插件README。未提交、推送或额外打包。

### TASK-20261106-004 — 比较视频标签模型并接回 MiniCPM-V 4.7

- 状态：ready-for-human
- 目标：恢复原生视频景别/运镜标签识别；用户明确准确率优先，并提出采用新发布的 MiniCPM-V 4.7。
- 对比：在本机 RTX 3070 Ti Laptop 8GB 上，按固定清单对6段1.7～4.8秒动画素材真实推理并抽帧核对。MiniCPM 4.6（明确类别定义）平均4.14秒/段、峰值分配3897MiB；Qwen3-VL Embedding-2B 0.83秒/段、4415MiB，Reranker-2B完整13类判断6.07秒/段、4444MiB；MiniCPM 4.7-1B 2.97秒/段、3822MiB。耗时均不含加载，采样/提示词/运行库各按对应方案，属于实现方案比较；样本无人工真值，不能作为模型总体准确率或纯模型加速比。4.7手部特写正确，但人物中近景与腿部局部镜头仍有分歧/误判。
- 修改：插件原分析入口改传 engine=minicpm，显示实际模型并保留确认写入整条素材。后端 native_shot_service 独立子进程加载4.7-1B，原始帧闭区间FFV1临时无损裁剪并计包核对；PyAV仅缓存采样帧，保留主/子帧顺序及重复；>32秒关闭子帧拼图并提示稀疏采样。严格JSON枚举、未知不生成标签、单帧不返回运镜；索引/重试与分析原子互斥，关闭门禁阻止新分析；异常/超时释放任务状态与临时目录。旧API省略engine仍走经典分析。
- 安装：官方4.7-1B固定revision ad9bf379…，3.11GB权重及分词器SHA256核验通过；独立target运行库为Transformers5.22.1/tokenizers0.23.1/huggingface-hub1.31.0/safetensors0.8.0，原后端Transformers仍5.7.0。新增tools/prepare_minicpm47.py供新机器显式准备。5.18.0最低版本存在视频拼帧回归，改用5.22.1；旧5.18安装元数据的递归清理被执行策略拦截，实际导入5.22.1已核对。
- 验证：新增服务函数以真实素材第6～35帧推理返回200、特写/固定镜头，含裁剪与冷加载16.57秒，结束后临时分析目录为空。修改JS语法、5份Python AST、两仓库diff及UTF-8无BOM检查通过；独立只读复核后修复了枚举猜测、单帧运镜、任务互斥、关闭竞态与视频解码顺序。按用户规则未新增或运行测试套件。
- 边界：当前Eagle与5006未运行，宿主入口及真实标签写入待下次打开/重载验收；未改素材标签、主题或索引。长片段/4K/VFR质量未实测，VFR仍按平均帧率采样；其他消费者同时搜索可能争用显存并明确报错。未提交或推送。

### TASK-20261106-003 — 发布插件与配套后端并核对 Claude 署名

- 状态：ready-for-human
- 目标：提交并推送当前改动到 GitHub，移除 Claude 协助者。
- 范围：插件菜单对齐、九项检索整理扩展及本地已有的三个待推送提交；配套后端接续候选开头复核。发布目标为插件 master 与后端 main，本地 .claude/launch.json 不纳入提交。
- 署名核对：GitHub 两仓库 collaborators、contributors 均仅有 zyc2pi；当前分支历史的作者、提交者及提交说明均无 Claude/Anthropic 署名，本轮无需再次改写历史。
- 验证：修改的 12 份 JavaScript 语法检查、4 份 Python AST、两仓库 diff 与凭据模式检查通过。本次发布不运行测试套件，不启动服务或操作真实素材；功能验收边界沿用 TASK-20261106-002。

### TASK-20261106-002 — 检索与整理九项扩展

- 状态：ready-for-human
- 目标：实现用户选定的样例管理、收录筛选、每素材展示限制、时序步骤、片段镜头分析、接续候选开头复核、索引覆盖清单、查询命中数筛选与片头参考。
- 修改：exampleSearch 增反馈样例管理与0～1排除力度；search/warehouse 统一三个本地筛选，按原相似度选每素材前1/3/5项后排序，保存/导出沿用可见结果，筛选随会话和主题浏览位置保存。归属快照等待、失败重试与过期代次保护。时序步骤支持定位播放。新增 shotAnalysis 按需分析并经确认合并素材标签，保存后刷新标签。设置页按模型显示分页覆盖清单及 Eagle 定位。
- 修改（接续）：新增片头区间参考；单独复核入口按原模型配置、按素材ID解析后的源重新初筛，最多复核前20个候选开头，保留原分数、失败项和其余候选，独立复核排序及主题编辑选项。后端 search_visual 增 continuation_review 能力、实际帧率探测、单次抽帧超时、候选阶段120秒预算、256项文件指纹缓存及复核重入保护。显式复核跳过普通搜索缓存。相关 README、AGENT 与模块契约同步。
- 验证：修改 JS node --check、Python AST、两仓库 diff 检查通过。frameSearch/api/searchReliability 3个单元文件通过；Edge headless EXTENSIONS（新增，覆盖九项入口及标签保存刷新、已收录/未收录与可见保存范围）、FILTER、PREVIEW 分段通过。后端 test_frame_query/test_api_v1 共50项通过（本机直接导入链触发 PyArrow DLL 访问异常，预先导入 pyarrow 后运行通过，未修改环境）。1100px浅色、640px深色静态截图核对新增筛选对齐。
- 复查修复：同库主题变化时归属快照沿用旧数据直至新快照就绪，归属更新重排后恢复浏览位置，避免归属筛选下主题写入清空选择并跳回顶部；搜索完成时归属读取失败只提示，不再作废结果。修改 JS node --check、searchReliability/searchIndexCache/ui/warehouseNavigation 单元及 EXTENSIONS、FILTER、RELATIONS 分段通过。
- 边界：5006当前未运行，未启动真实后端或操作真实素材；真实 Eagle 操作、镜头分析质量与接续效果待验收。复核沿用现有全局模型生命周期，并发切换模型/维度可能报候选失败，可重试；取消只停止等待。保留此前菜单对齐修改与 .claude，未提交或推送。

### TASK-20261106-001 — 菜单选项对齐

- 状态：ready-for-human
- 目标：检查并修正前端菜单选项对齐问题。
- 修改：仅调整 style.css 的相关规则。「显示」的预览方式/排序改用统一 56px 标签列；新搜索阈值滑条与其余筛选控件左对齐；「主题管理」「整理所选」（含结果右键菜单）的标题与选项文字统一横向内边距。同步 ui-preview 契约。
- 验证：Edge 无头浏览器加载实际 HTML/CSS（不执行业务脚本）检查菜单截图及元素坐标，确认两项显示下拉框同宽同起点、六个筛选控件左边缘一致、两个操作菜单标题和选项文字对齐；核对 1100px 浅色及 640px 深色显示菜单。git diff --check 通过。
- 边界：按用户规则未新增、修改或运行测试用例/套件；未在真实 Eagle 中重载验收，未操作真实库、后端或个人配置，未提交或推送。

### TASK-20261105-008 — 预览区「找接续画面」

- 状态：ready-for-human
- 目标：用户提出在预览中取片段最后几帧或一段画面，找可以衔接的相似镜头。
- 方案：经用户选择，取帧范围两种都提供（片段结尾 / 播放头之前，0.2～10 秒，默认结尾 1 秒），并接受这一版只按画面内容匹配（CLIP 类图像向量不含运动方向/速度，动作匹配需视频模型，另行授权）。
- 修改：预览区「以当前帧找相似」旁新增「找接续画面」及 ▾ 取帧设置下拉（与「⋯」共用 fixed 定位与关闭逻辑）。FrameSearch.continuation 以 video_path+起止原始帧发视觉检索，复用后端已有的区间采样、均值池化及「只排除重叠自身镜头」，聚合固定 max；查询参考区显示区间末帧和时间段。新增 Config.continuationMode / continuationSeconds，PreviewPlayer.sourceFrameAt 与 Search.getPreviewSourceFrame 读取播放头源帧。后端未改。README、AGENT.md、docs/contracts/search.md、ui-preview.md 同步；frameSearch.test 补 Config/style 桩及区间计算、两种模式请求和无预览报错用例。
- 验证：全部 JS node --check 与 32 个单元测试通过；Edge headless PREVIEW、LAYOUT、SETTINGS 分段及完整默认 warehouse.smoke.js 通过，截图核对 1100px 预览区按钮排布。
- 边界：未在真实 Eagle 与真实素材上验收接续效果；下拉菜单展开样式未截图核对。未提交或推送。

### TASK-20261105-007 — 清理仓库目录多余文件

- 状态：ready-for-human
- 目标：清理根目录无用文件与不属于插件仓库的测试。
- 修改：旧版界面反馈截图（03f1377a-….png）、7 月旧打包产物 视频语义搜索.eagleplugin、旧格式 saves/（9 个存档已全部记入仓库 imported，确认迁移完成）移入回收站。8 个 2026-09～10 的 REVIEW/UPDATE/SOLUTION/WAREHOUSE-REVIEW 报告 git mv 至 docs/history/，README、ROADMAP、AGENT.md 及报告内相对链接同步。删除 tests/backendPackage.smoke.js（只测后端仓库的配置加载器，应属后端）。保留 searchSecurity.smoke.js、warehouse.benchmark.js（可运行且被文档引用）。
- 验证：删除前 backendPackage.smoke 与 warehouse.benchmark 均可运行；改动后检查链接目标存在、git diff --check。
- 边界：未提交或推送；.claude/launch.json 为本地预览配置，未动。

### TASK-20261105-006 — 仓库按全部/分类批量更新主题

- 状态：ready-for-human
- 目标：仓库「全部主题」一键全部更新，选中分类时一键更新该分类（含子分类）的全部主题。
- 修改：仓库工具栏新增 `#warehouse-update-all`，随分类筛选切换「全部更新」/「更新该分类全部主题」，服务离线、建索引或已有搜索/更新/保存时禁用。warehouseUpdates 抽出 `computeUpdate` 供单主题与批量共用；`batchUpdate` 串行重放并显示 n/m，可停止，算完后列出有变化的主题勾选，一次「应用所选」逐个 `replace`（各自版本校验与原子提交），失败不中断其余，结束汇总成功/无变化/失败/跳过/未写入/未计算。交互方式（先汇总再一次确认）经用户选择。范围按分类不受名称查找与常用筛选影响；缺搜索条件的旧主题跳过。README、docs/contracts/warehouse.md、AGENT.md 同步；smoke 新增 WAREHOUSE_BATCH_ONLY 分段（范围含子分类、确认前不写入、只写勾选、版本冲突、停止不写入、离线禁用）。
- 验证：全部 JS node --check 与 32 个单元测试通过（indexRetry 测试桩无 Warehouse，plugin 调用加存在判断）；Edge headless 的 BATCH、CATEGORY、SELECTION、SETTINGS、LAYOUT、THEME、COLLECTION 分段及完整默认 warehouse.smoke.js 通过。
- 边界：需在 Eagle 中重载插件，用真实主题验收批量耗时与结果；未提交或推送。

### TASK-20261105-005 — 「在 Eagle 中定位」拆为两个入口

- 状态：ready-for-human
- 目标：解决定位后文件夹视图停在顶部、需手动翻找素材的问题。
- 背景：Eagle 插件 API 只有 folder.open、item.select、item.open，没有文件夹视图内滚动到素材的接口；选中后右侧详情会变，但列表不滚动。
- 修改：预览区次要操作改为「在全部中显示」（新增 Bridge.revealInAll，调用 eagle.item.open 后 app.show，由 Eagle 原生滚到素材，会离开当前文件夹）与「打开所在文件夹」（保留 locateInEagle 原逻辑，悬停提示说明不会自动滚动）。两者在素材不在库时禁用，失败弹出提示。重复检测的「在 Eagle 中选中」不变。README、AGENT.md、docs/contracts/ui-preview.md 同步。
- 验证：全部 JS node --check 与 32 个单元测试通过；Edge headless PREVIEW、LAYOUT smoke 分段通过。
- 边界：本会话没有电脑操控工具，未在真实 Eagle 中实测；item.open 是否在当前 Eagle 版本中滚到素材、是否保留文件夹上下文，需重载插件后人工确认。未提交或推送。

### TASK-20261105-005 — 筛选弹层与设置弹窗紧凑排布

- 状态：ready-for-human
- 目标：用户反馈筛选和设置空隙过多，改为更紧凑的排布。
- 修改：筛选弹层各分区改为两列网格（左侧短标签、右侧控件），「素材加入时间」简为「加入时间」，评分下拉补标签，片段时长上下限合并为一行「[≥] – [≤] 秒」，自定义日期放入控件列，空提示/错误不占行距。设置弹窗（仅 #settings-form）改为标签在左、控件在右，数字框定宽，成对字段逐行排列，提示文字紧贴上一项、字号缩小，分组内边距与行距收紧；640px 以下回到上下排列。只改 index.html 结构顺序与 style.css，ID 与事件不变。
- 验证：ui.test 通过；Edge headless 的 FILTER、SETTINGS、LAYOUT、THEME、SCOPE、RELATIONS 分段及完整默认 warehouse.smoke.js 通过；本地静态页截图核对设置弹窗、主题/新搜索两种筛选弹层（含自定义日期）。
- 边界：需在 Eagle 中重载插件验收；未提交或推送。

### TASK-20261105-004 — 预览区操作分层改版

- 状态：ready-for-human
- 目标：按用户逐项确认的方案整理预览区右侧，突出找相似，收纳偶尔使用的操作。
- 修改：「以当前帧找相似」改为唯一蓝色主按钮（离线/索引中照旧禁用变灰）；新增「更多这类／不要这类」，只作用于当前预览片段，不改动选择（非反馈结果时「更多这类」以该片段新开反馈检索，「不要这类」仅在反馈结果出现）。「在 Eagle 中定位」「当前帧设为封面」（仅主题）「添加标签」「排除所在子文件夹」先试「⋯」菜单，用户看后要求铺开，改为一行轻量次要按钮（淡阴影描边），「收起」在该行最右端（顶部预览中位于右下角）；随后按用户要求在该行加「⋯」菜单，收纳设为封面及「整理所选」中的添加到主题、从主题移除、调整评分（仅主题）、添加到新文件夹、导出为时间线、评测标记（仅评测模式），均只作用于当前预览片段且不清除选择；「排除所在子文件夹」改名「排除该子文件夹」；右下角按钮改名「收起预览」，浅蓝底蓝字、字号略大以便连续查看时找到；「添加标签」随后也收进「⋯」。最终按用户要求调整轻重：「以当前帧找相似」去掉实心蓝，与「更多这类」及下方操作行同为白底淡阴影按钮，「收起预览」改为预览区唯一实心蓝按钮。ManualAdd 新增 openFor、editScores 可传片段，EvalRecorder.judge 可传片段；manualAdd.test 注入点同步。逐帧改为箭头图标；快捷键说明改为悬停提示；顶部预览各行不再被压缩，空间不足时滚动；无标签时隐藏标签区；顶部预览新增相似度/人工评分与所属主题胶囊。ExampleSearch.feedback、openOrganize、排除子文件夹改为可传入目标片段。smoke 中封面按钮可见性断言改为按新位置判断。README 与 docs/contracts/ui-preview.md 同步。
- 验证：全部 JS node --check 与 32 个单元测试通过；Edge headless 完整默认 warehouse.smoke.js 通过，PREVIEW/LAYOUT/SELECTION/THEME/FILTER/DRAG 分段通过；临时脚本截图核对顶部预览与右侧详情两种布局、深浅色。
- 边界：需在 Eagle 中重载插件验收；预览区「更多这类／不要这类」、添加标签及排除文件夹的真实检索效果未在真实库上验证。未提交或推送。

### TASK-20261105-003 — 组合检索、索引管理、TransNetV2、评测工具与结构整理

- 状态：ready-for-human
- 目标：按用户要求实现复查建议中除美学评分外的全部功能与优化。
- 修改（插件）：运镜/景别快捷筛选按钮；搜索前 AI 改写预览（precomputed_plan 随 recipe 保存）；正负样本反馈检索（feedback 检索种类，整理所选菜单三入口）；时序组合查询（`A → B` 语法与「时序」对话框，sequence 检索种类）；后台自动检查新素材（开窗/索引完成后探测，左栏 +N，搜索开始即中止）；设置页索引管理；TransNetV2 镜头切分选项及能力检查；评测记录模式、评测汇总与性能自检。新增 aiPlanReview / exampleSearch / evalRecorder / settingsPanel 模块，设置页改为声明式字段表，plugin.js 1503→1313 行。AGENT.md 契约按模块原样迁至 docs/contracts/（逐行核对无遗漏）。smoke 搜索计数与已移除列表计数改为从夹具推导，夹具内关闭后台自动检查。
- 修改（后端）：`/api/v1/search_feedback`、`/api/v1/search_sequence`（scene_query_service）、`/api/v1/index/stats`、`/api/v1/index/trash`（index_admin，移入 indexes/.trash）；`shot_detection=transnetv2` 索引选项（transnet_shots + 原样引入的 MIT 模型代码，失败回退余弦）；health 新增 index_admin/search_feedback/search_sequence/transnetv2_shots；`.` 开头目录不视为模型目录；tools/prepare_transnetv2.py。经用户同意下载 TransNetV2 权重到 models/transnetv2（HF Sn4kehead/TransNetV2@db6ceab，SHA256 与 LFS 记录一致，models/ 已 gitignore）。
- 验证：插件全部 JS node --check、32 个单元测试文件通过；完整默认 warehouse.smoke.js（Edge headless）全程通过，另跑设置/筛选/布局/范围等分段。后端全量 unittest 通过（含新增 test_scene_query、test_transnet_shots）；TransNetV2 在合成 3 镜头视频上 CUDA 2.2 秒切出正确边界（帧 100、175）。
- 边界：未重启 5006，后端新接口需在设置中「重启搜索服务」后生效；未在真实 Eagle 宿主及真实素材上验收新入口、反馈/时序检索质量、TransNetV2 真实切分质量与耗时、自动检查的后台负载。评测基线仍需人工标注。新提交前已先提交上一轮验收改动（91a8fc8）；本轮未提交或推送。

### TASK-20261105-002 — 修复 API 单元及完整 smoke 的过期夹具

- 状态：ready-for-human
- 目标：解决 api.test 的能力声明缺失与完整 smoke 连续收录中断，完成相关回归。
- 修改：api 测试桩声明 library_prune，并验证缺少能力时拒绝提交全库索引。indexRetry 桩补 document.addEventListener，适配窗口隐藏监听。连续收录不再强点隐藏的取消选择按钮，显式清空并核对选择数量，避免误选第三个片段导致评分不全；增加独立 COLLECTION 分段与失败时的收录状态诊断。历史恢复及复制主题分段各自准备非空搜索结果，避免跨段空状态生成无效夹具；后续导航按名称查找目标，备份操作先展开维护区。未修改产品逻辑或放宽原有收录校验。
- 验证：32 个单元测试文件全部通过；Edge headless 的 COLLECTION 分段与完整默认 warehouse.smoke.js 全部通过，后者已跑完原先中断之后的历史恢复、复制、组合筛选、导航及备份导入导出。修改脚本 node --check、git diff --check 与 UTF-8 无 BOM 检查通过。
- 边界：使用 Edge 无头浏览器及隔离夹具，未操作真实 Eagle、素材库或后端。保留原有工作区修改，未提交或推送。

### TASK-20261105-001 — 修复快速重开及磁盘缓存孤儿文件

- 状态：ready-for-human
- 目标：修复本轮代码审查发现的开窗去重遗漏和缓存容量管理漏洞。
- 修改：开窗去重依据初始化前是否已收到宿主显示事件，隐藏窗口即取消待跳过标记，移除 1.5 秒时间窗。磁盘缓存初始化时只扫描本目录的普通哈希命名图片，删除无索引引用的孤儿文件，覆盖索引损坏、丢失及异常退出情况；不递归或删除其他类型文件。
- 备注：plugin.js、thumbDiskCache.js 的 node --check 与 git diff --check 通过；静态核对已收到显示事件后的初始化重放、未收到事件时的一次去重及隐藏后取消去重分支，并核对孤儿清理仅匹配当前目录的普通哈希图片。按用户规则不新增、修改或运行测试用例/套件，未操作真实 Eagle 或缓存，宿主行为尚待重载验收。保留原有工作区修改，未提交或推送。

### TASK-20261105-001 — 管理分类改为即时保存，范围树记住展开，全局细滚动条

- 状态：ready-for-human
- 目标：修正管理分类弹窗的混乱交互；搜索范围弹窗记住文件夹展开状态；全部滚动条改细。
- 修改：管理分类改为「名称 | 上级分类 | 删除」三列对齐，层级用名称缩进；名称回车/失焦保存、Esc 还原，改上级立即移动，去掉保存按钮；失败显示错误并回滚输入。修复在分类名称框回车会触发新建表单提交的问题。新建改为列表下方单行（名称+上级+新建），底部只留「完成」；删除二次确认文案缩短为「确认删除」。范围树展开状态按素材库存 localStorage，读写失败忽略。左栏 6px 滚动条样式提升为全局。
- 验证：plugin.js、warehouse.js node --check 通过；CATEGORY、SCOPE、SETTINGS、LAYOUT smoke 分段通过；临时脚本复用 smoke 夹具验证新建/回车改名不新建/Esc 还原/改上级/重名回滚/删除确认及范围树重开保持展开，并截图检查。单元测试除 api.test（已知）与 indexRetry.test 外通过；后者因工作区已有未提交的 plugin.js visibilitychange 改动在测试桩中缺 addEventListener，与本任务无关，未处理。
- 边界：需重载 Eagle 插件验收；未操作真实库，未提交或推送。

### TASK-20261104-008 — 预览图缓存持久保存

- 状态：ready-for-human
- 目标：在用户设置的缓存上限内长期保存已看过的预览图，下次打开插件更快显示。
- 修改：新增 js/thumbDiskCache.js 作为 ThumbLoader 第二层，写入插件目录 cache/thumbnails（已 gitignore）。键为规范化视频路径+帧号，不含服务地址；记录 Eagle 素材 size:lastModified，指纹变化即失效重取。沿用「最多缓存张数 / 缓存上限 MB」，磁盘按实际文件字节 LRU 淘汰，任一为 0 清空停用；索引去抖原子保存，卸载/隐藏时同步落盘，损坏索引从空开始。内存未命中先读磁盘再请求服务，成功解码后写入；全库清理只删除已不在库中的视频的磁盘预览图。缺少 fs/Buffer 能力（浏览器测试环境）时自动停用。设置说明、README、AGENT.md 同步。
- 验证：修改脚本 node --check 通过；临时目录内实测写入/读取、路径大小写与端口无关、模拟重启后仍命中、素材变化失效、张数上限淘汰最旧、清理删除文件、损坏索引容错、上限为 0 清空。thumbnailLoader、searchReliability、searchIndexCache、ui、reliability 单元测试及 SETTINGS、PREVIEW、LAYOUT 浏览器分段通过。
- 边界：需重载 Eagle 插件，浏览一次后再重开验收实际提速；未操作真实库或后端，未提交或推送。

### TASK-20261104-007 — 拆分 search.js 预览播放器模块

- 状态：ready-for-human
- 目标：把悬停播放与预览面板的媒体状态机从 search.js 拆为独立模块，行为不变。
- 修改：新增 js/previewPlayer.js（`PreviewPlayer.create(el, { previewStartFrame })`），原样迁移悬停播放、同源接管、定位、停滞检测/单次重载、缓冲提示、代次保护、逐帧与截图代次检查；与 Search 共享同一 `el` 对象，接管后替换的 `el.previewVideo` 双方一致。Search 保留 openPreview/closePreview 的详情、高亮、滚动及事件派发，媒体部分改调 prepare/start/close/teardown，对外接口与 DOM id 不变；迁移代码与原文逐行比对一致。index.html 在 search.js 前加载新模块，search.js 约 72KB→62KB。同时修正 TASK-006 的 showPlugin 去重：原 1.5 秒时间窗会吞掉快速关闭重开的范围重置（SESSION_SCOPE 分段复现），改为只跳过初始化后紧随的一次宿主显示事件。
- 测试：经用户同意，searchReliability / searchIndexCache / thumbnailLoader / searchSecurity 在 search.js 前加载 previewPlayer.js，ui.test 合并两文件检查，注入的 hover 改为 player.hover。另修已有失败：两个测试桩补 `style`（TASK-004 缩略图隐藏引入），searchSecurity 预览文本断言改为现行的起止时间显示；均先在 HEAD 临时 worktree 中确认拆分前即以相同错误失败。
- 验证：全部 JS node --check 通过；单元测试 31/32 通过，api.test 因 library_prune 能力桩缺失在 HEAD 上同样失败，未处理。Edge headless 下 PREVIEW、DRAG、RELATIONS、SELECTION、LAYOUT、THEME、FILTER、SETTINGS、CATEGORY、SESSION_SCOPE、SCOPE 共 11 个分段通过，searchSecurity smoke 通过；默认整段 smoke 停在与拆分前相同的连续收录分段。
- 边界：Eagle 宿主内悬停播放、双击接管、停帧恢复与逐帧需重载插件验收；未操作宿主、真实库或后端，未提交或推送。

### TASK-20261104-006 — 复查 bug 修复、时间线导出、新素材检查与全库索引确认

- 状态：ready-for-human
- 目标：处理整体复查列出的 bug 与功能建议。
- 修改：全库索引提交前核对清单——只读预演主题清理，清单骤减（为 0 或少于上次 70%）、将清理主题片段或 Ctrl+I 触发时弹窗确认，自动索引骤减直接跳过，完成后清理再次校验清单。快捷键弹窗打开时只响应 Esc，仓库改为 Ctrl+B，Ctrl+K 在主题/仓库页先回新搜索。showPlugin 只跳过初始化后紧随的一次宿主显示事件（TASK-007 修正）；窗口尺寸记录最大化状态、最大化时保留普通尺寸，宿主接口 3 秒超时。新增 timelineExport.js 导出 FCP7 XML（所选/全部），仓库「检查新素材」只在主题更新后加入的视频内按原条件探测，结果仅展示并可进入原更新预览。新增 Dom.confirm。历史任务原样移至 TASKS-ARCHIVE.md。
- 未改：排除词已由后端 `-词` 语法支持（embedding_model `_split_negative_terms`），复查建议有误，不重复实现。search.js 预览播放器拆分需同步改写以源码注入方式加载的单元测试并做宿主验收，另行处理。
- 验证：全部 JS 与 smoke 脚本 node --check、diff、UTF-8 无 BOM 检查通过；XML 生成器独立运行核对盘符/中文路径编码、NTSC 帧率、包含帧换算与转义。默认整段 smoke（Edge headless，NODE_PATH 借用 @playwright/mcp）修正过期用例后依次通过搜索/整理/保存、主题移除、人工收录、仓库可用性及整理功能分段（含新增导出按钮的菜单断言），停在连续收录分段「添加到主题」提交按钮未启用，属同类历史漂移，未继续修。修正项：全库请求 73/本地显示 72、阈值为本地筛选、无选中时整理入口隐藏、打开主题直接恢复位置、空搜索页夹具补 recipe/重新搜索。按用户规则未运行单元测试套件。
- 边界：全库确认、检查新素材、时间线导入 PR/DaVinci、窗口最大化恢复及 Ctrl+B 均需在真实 Eagle 与剪辑软件中验收；未操作宿主、真实库、索引或后端，保留本地截图，未提交或推送。

### TASK-20261104-005 — 窗口尺寸记忆与 AI 安装指引

- 状态：ready-for-human
- 目标：下次打开插件时沿用上次窗口宽高，并向安装者说明原项目环境、配套后端和插件的关系，提供可复制给 AI 的安装指令。
- 修改：LayoutPanels 保存原生窗口 outerWidth/outerHeight，拖动调窗防抖保存，隐藏和卸载时补存；初始化通过 Eagle window.setSize 恢复，并按当前屏幕可用尺寸限界，兼容 manifest 的 800×560 最小尺寸。README 新增环境复用说明与 AI 辅助安装，列出两个配套仓库和原项目、依赖检查及 health 验收条件。
- 验证：layoutPanels.js 的 node --check、diff 与 UTF-8 无 BOM 检查通过；核对 Eagle 官方 setSize(width,height) 接口。按用户规则未新增、修改或运行测试用例/套件。用户停止电脑操作后，未继续窗口关闭重开的实机验证。
- 边界：尺寸记忆按整个插件窗口实现，安装指引随源码发布；本次不额外生成分发包，保留本地截图及个人运行数据。

### TASK-20261104-004 — 修复开窗缩略图失败及收细左栏滚动条

- 状态：ready-for-human
- 目标：修复用户截图中全部缩略图破图、服务停在加载状态的问题，并降低左侧滚动条的视觉存在感。
- 原因：真实宿主控制台确认 onPluginShow 早于 onPluginCreate，范围重置调用 Search.render 时结果 DOM 尚未绑定，异常中断后续服务连接；图片在服务离线时失败后也没有重连重试。普通重载还可能复用宿主旧脚本缓存。
- 修改：插件就绪前暂存显示事件，初始化完成后重放；可见窗口重载也主动进入连接流程。缩略图使用 WeakMap 保存失败请求，服务恢复后重新排队，保留懒加载与六并发，加载/失败时隐藏破图图标和溢出替代文字。左栏滚动条改为 6px、透明轨道、低对比圆角滑块，悬停增强并去掉箭头。
- 验证：两个修改脚本 node --check、diff 检查通过；真实 Eagle 窗口清除本次旧资源缓存后重载，确认服务 health.success=true、模型已加载、绑定当前 Eagle 主进程；重新打开原有主题，首屏缩略图正常显示，预览图请求返回 200，左栏显示细滚动条。开发工具临时停用缓存选项已恢复并关闭工具。按用户规则未新增、修改或运行测试用例/套件。
- 边界：仅浏览已有主题与重载插件，未搜索、建索引或改写真实主题/素材；搜索服务由插件正常拉起并随 Eagle 生命周期运行。本修复随当前发布一并提交。

### TASK-20261104-003 — 发布插件与配套后端，整理项目致谢及历史署名

- 状态：ready-for-human
- 目标：按用户要求发布当前插件和配套后端，项目介绍首句感谢原项目及作者；用户明确同意移除历史工具共同作者署名并更新远程默认分支。
- 范围：插件本轮源码、已有验证脚本、说明及 8 个新增前端模块；后端全库失效清理、Eagle 生命周期及配套说明和依赖。两侧 README 首句链接 TuanAMV/Auto-scenes-extraction 及作者 TuanAMV。排除本地 UUID 截图、个人配置、日志、真实库/主题/索引、模型及打包产物。
- 发布前核对：fetch 后插件 master 与 origin/master 均为 c529d7d，后端 main 与 origin/main 均为 e38e1ad，均无落后或待推送提交；候选文件凭据模式扫描、diff 检查通过。29 个修改/新增 JavaScript 文件 node --check、6 份 Python AST 语法检查通过；本次未新增、修改或运行测试用例/套件。
- 历史处理：仅移除工具共同作者提交尾注，保持全部提交的代码树、父子结构、作者、提交者、时间及其余说明；在本地 Git 元数据保留原分支备份，用精确旧远程提交的 force-with-lease 更新两个既有默认分支。提交哈希随父提交变化，GitHub 协作者权限保持当前用户。
- 边界：发布前的真实 Eagle 宿主及数据验收边界见对应任务记录。本次发布操作不启动服务或清理真实数据。

### TASK-20261104-002 — 界面改为 Eagle 浅色风格与线性图标

- 状态：ready-for-human
- 目标：用户认为界面不够精致，选定“Eagle 原生风、浅色为主”方向换皮，功能与布局不变。
- 修改：仅 style.css 与 warehouseNavigation.js 一行。
  - 浅色：内容区纯白，侧栏/详情浅灰（--bg-side），按钮、输入框、菜单改为无边框填充；结果栏操作改为悬停才显底色的幽灵按钮；菜单、弹窗、提示用柔和阴影外圈代替边框。
  - 卡片：结果与仓库卡片去掉边框、阴影和上浮，画面圆角，选中显示蓝色光环加浅蓝底；标签改为填充胶囊。
  - 图标：⚙ ☆ ★ ▦ ▫ ▾ ＋ ▧ 等字符改用 CSS 遮罩线性图标，搜索框内加放大镜、筛选按钮加图标；常用主题显示黄色实心星，导航主题行新增 data-favorite 供样式区分。
  - 去掉背景色过渡动画，避免切换主题时控件渐变。
  - 夜间配色保持 TASK-20261027-016 的参考图深灰，仅补新变量。
- 验证：ui.test 通过；以 Edge 运行 12 项分段 smoke 全部通过（含并行会话的测试修复）；临时页面查看 1100px 浅色结果页、仓库页及夜间截图。
- 边界：并行会话同时在本目录修改 HTML/JS，本任务刻意只改样式以避免冲突。需重载 Eagle 插件验收；未提交或推送。

### TASK-20261104-001 — 全库索引同步清理失效素材

- 状态：ready-for-human
- 目标：执行全库索引后清理当前库各模型索引、缓存和有效主题中的已删除素材；用户明确保留回收站和历史备份，并允许重置其他库共用的可重建预览缓存。
- 修改：后端在同一串行索引任务内清理当前库各模型/维度的 v2 Lance 场景及跳过、失败清单，索引读取异常显式失败；重置哈希命名的预览图与临时预览片段，v2 任务不再清空整个 temp，帧提取失败也释放本次临时目录。任务记录保留全库清理及失败重试语义，新增 library_prune 能力校验。插件成功终态按新鲜 Eagle 素材清单清理有效主题的 matches、removedMatches、refinement 候选、newKeys 和来源引用，移动素材优先按 ID 更新路径，保留人工评分、审阅及独立封面图片；同步当前搜索、返回会话、缩略图、归属和撤销状态。主题统一指纹锁/原子提交、递增版本，切库时拒绝提交，本次写入跳过历史淘汰；跨库导入快照及只读旧索引保留。
- 验证：修改的 9 个 JavaScript 脚本 node --check、4 份 Python AST 语法检查及两仓库 diff 检查通过；临时启动 5006 后 health 返回 success=true、library_prune=true、模型已加载，因 Eagle 未运行，检查后通过认证 shutdown 关闭本次进程。按用户协作规则未新增、修改或运行测试用例/套件。
- 边界：需重载/重新打开 Eagle 插件后执行全库索引，尚未操作真实素材、索引或主题进行清理验收。完整库模式（含已有自动全库入口及重建）沿用清理语义，局部索引及局部失败重试不把子集用于删除判断。Lance 历史版本和仓库不可变资源继续供历史恢复使用，本次清理不执行物理压缩。保留既有工作区修改，未提交或推送。

### TASK-20261103-002 — 修复既有失败测试与组合筛选防抖失效

- 状态：ready-for-human
- 目标：逐项核对并修复所列 6 个单元失败、SESSION_SCOPE / SCOPE / RELATIONS 及 LAYOUT 后半段，保留原已通过的 8 个分段。
- 过期测试：api 仍要求已移除的 use_dedup，改查两个去重字段均省略；indexRetry 配置桩补 scopeExcludeFolderIds；manualAdd 补真实 categoryTree；searchIndexCache 补真实 SearchRecipe.options；searchReliability 补持久的阈值 DOM、真实 options 和 writeTime 桩；warehouseNavigation 补导航协作桩。SESSION_SCOPE / SCOPE 改查全库请求不携带路径、当前范围本地筛选正确，保留搜索配方的额外排除断言。
- 产品缺陷：rememberTopicPosition 在失焦或滚动保存浏览位置时清除 sceneQueryTimer，可能取消尚未应用的输入。取消筛选计时器改放实际导航入口，保存浏览位置只读状态；已有组合筛选 smoke 补显式失焦复现，RELATIONS / LAYOUT 恢复通过。
- 验证：拆分前后均以 Edge headless 跑通 THEME、FILTER、PREVIEW、DRAG、SETTINGS、SELECTION、CATEGORY、RESULT_SELECTION、SESSION_SCOPE、SCOPE、RELATIONS、LAYOUT 共 12 个分段；最终 32 个单元测试文件、66 个 JS 的 node --check、diff 与 UTF-8 无 BOM 检查通过。使用指定 NODE_PATH，无新增测试文件。
- 边界：额外尝试默认整段 smoke，仍停在原始候选数的旧断言（预期 72、全库实际 73），未扩修整个默认长流程；本记录的通过结论限定上述单元和分段。真实 Eagle 宿主尚待重载验收；本任务未操作后端、个人配置或真实素材库，保留既有及同期工作区修改，未提交或推送。

### TASK-20261103-003 — 按职责拆分 warehouse.js

- 状态：ready-for-human
- 目标：沿用全局 IIFE 与 index.html 加载方式，拆分仓库界面职责并保持既有 Warehouse 接口、DOM id 和操作语义。
- 修改：新增 warehouseCards（卡片/列表、分页缩略图、框选与右键批量管理）、warehouseCategories（分类选择与最近使用）、warehouseEditor（表单草稿、条件回填与提交）、warehouseUpdates（变化预览、历史恢复与副本）、warehouseRecovery（备份/回收站与仓库包操作）。warehouse.js 从约 2090 行降至约 930 行，保留主题加载、浏览恢复、片段整理、分类管理和库/导航代次协调，并保留同期新增的素材清理入口。列表和编辑状态分别由对应模块持有，写入后的数据刷新通过回调同步。
- 接线：5 个新文件先于 warehouse.js 加入 index.html；直接 vm 加载的导航单元同步加载子模块。smoke 主入口继续读取 index.html 清单，两个独立偏好窗口同步加载仓库依赖，并只为导航协作提供隔离桩。AGENT.md 文件地图同步更新。
- 验证：最终 66 个 JS 语法检查、32 个单元测试文件及上述全部 12 个 smoke 分段通过。回归中补回片段移除列表共用的分页常量；通过现有 helper 在内存中独立运行更新/历史恢复、副本、偏好初始化、备份导入导出，覆盖取消、写失败重试、版本冲突及切库保护。备份操作按当前折叠区入口展开后验证。代码审查及 diff 检查完成。
- 边界：默认整段 smoke 的旧计数断言和真实 Eagle 宿主验收范围见上一任务；未新增测试文件或构建步骤。本任务未操作后端、个人配置或真实素材库，保留既有及同期工作区修改，未提交或推送。

### TASK-20261103-001 — 前端整体重构：清理、样式规范、布局与模块拆分

- 状态：ready-for-human
- 目标：保持现有风格，整体整理前端：清理遗留代码，统一样式变量，收敛布局与入口，拆分 plugin.js。
- 修改：删除未加载的 topicReview.js、search.js 临时播放诊断（不再写 %TEMP% 日志）及无调用的 debounce/throttle；新增 dom.js（esc/toast/h 构建与 LazyLoad）、layoutPanels.js、libraryTools.js，plugin.js 由约 1590 行降至约 1280 行。style.css 按变量/组件/框架/模块/响应式重写，统一字号、间距、圆角、控件 32/28px、阴影与层级，补上未定义的 --bg-alt，浅色下未索引提示改用可读的 --warn-text，断点收敛为 900/640/480，弹窗统一内边距并吸底操作栏。旧工具栏拆除：服务状态、索引、管理分类、备份、设置移入左栏底部，顶栏合并搜索框/主题标题与筛选，删除顶部及仓库页重复入口；未打开预览时收起素材详情，结果卡片最小宽 180px；无选中时隐藏「整理所选」。保留全部业务 ID 与事件语义。
- 测试：经用户同意同步更新测试。ui/indexRetry/thumbnailLoader 跟随新文件与布局；smoke 脚本清单改为读取 index.html（原清单漏 warehouseNavigation），初始化后回到新搜索，更新旧布局相邻与宽度断言，修正 Esc 右键菜单的时序竞争。
- 验证：全部 JS node --check 通过；单元测试与改前基线一致（api、indexRetry、manualAdd、searchIndexCache、searchReliability、warehouseNavigation 6 个改前即失败，报错相同，未处理）。借用 @playwright/mcp 内置 playwright 以 Edge 运行分段 smoke：主题、筛选、预览、拖拽、设置、仓库框选、分类、结果选择 8 项通过（改前 7 项）；布局项的紧凑布局部分通过，随后与 RELATIONS、SESSION_SCOPE、SCOPE 一样停在改前已有的失败点。另以示例数据查看 1100px 深浅色、主题页与仓库页截图。
- 边界：需重载 Eagle 插件验收真实宿主；完整 smoke 与上述 3 项分段失败为原有问题，未修复。未改后端、个人配置、真实库或主题，保留既有工作区修改，未提交或推送。

### TASK-20261031-001 — 结果内继续搜索与新旧分数权重

- 状态：ready-for-human
- 目标：在已搜出的仓库主题或普通搜索结果中继续语义搜索，支持反复搜索、保存，并通过 0～10 滑条调整上一轮与新词分数权重。
- 修改：结果工具栏增加「在结果中搜索」，固定当前筛选后全部候选镜头，以素材身份和原始帧边界精确取交集，沿用来源模型；新结果成为独立搜索并复用筛选、预览、整理、继续搜索和保存。0 为只用上一轮分数、5 各半、10 只用新词分数，搜前可选、搜后可即时调整；人工评分保持。保存与主题编辑保留候选和权重，更新只在固定候选内重搜、按加权分数应用阈值；缓存保留原始新词分数，命中后仍取交集及加权，移动素材先按 ID 解析现路径。原主题不自动写入，失败或取消保留来源。
- 验证：3 个修改脚本 node --check 与 diff 检查通过；静态核对候选范围、精确片段交集、0/5/10 加权公式、缓存命中、连续搜索、保存/重开/更新及取消路径。按协作规则未新增、修改或运行测试用例/套件，未进行 Eagle 宿主及真实素材搜索验证。
- 边界：需重载插件；查询效果受现有索引及搜索管线返回片段限制，固定候选不会随来源主题后来增删自动扩展。未修改后端、个人配置、真实素材库或主题，保留既有工作区修改，未提交或推送。

### TASK-20261030-011 — 新搜索全库检索与实时筛选

- 状态：ready-for-human
- 目标：新搜索每次检索全库，先选近 1 年后改为近 2 年时立即展示结果，无需重搜。
- 修改：新搜索请求不再传文件夹/日期路径限制，文本请求阈值固定为 0；保留完整返回结果，以当前时间、阈值、文件夹和组合条件本地显示。接入预设及自定义日期、阈值滑动的即时筛选；搜索完成保留条件，清除恢复不限时间/范围/阈值，从主题返回恢复原筛选。保存新主题时同步当前日期、阈值及文件夹条件，既有主题更新仍按已存 recipe 重放；视觉检索保留原阈值、相对截断及 Top100 规则。
- 验证：3 个修改脚本 node --check 与 diff 检查通过；静态核对新搜索全库请求、完整结果保留、即时筛选、清除、搜索完成、独立会话返回与保存条件路径。按协作规则未新增、修改或运行测试用例/套件，未进行 Eagle 宿主或真实素材搜索验证。
- 边界：需重载插件并重新执行一次搜索，才能取得新版全库结果；本地筛选只能显示当前索引和搜索管线返回的片段，既有主题仍限已存快照。本任务未修改共享后端、个人配置、真实库或主题，保留既有及并行出现的工作区修改，未提交或推送。

### TASK-20261030-010 — 完全退出 Eagle 时清理搜索 Python 服务

- 状态：ready-for-human
- 目标：解决 Eagle 已完全退出但搜索后端 Python 仍驻留的问题，关闭插件窗口时继续保留服务。
- 原因：原启动采用 detached/unref，后端没有绑定 Eagle 的存活周期。
- 修改：Windows 启动显式传入 Eagle 主进程 PID；共享后端在模型导入前持有主进程句柄，兼容从旧插件的祖先链识别宿主，避免插件窗口关闭、重载或换库误停。宿主退出后先取消索引，最多等待15秒，再退出服务及其子进程；手动独立启动继续独立运行，health 返回绑定 PID。同步声明已有 psutil 依赖和两侧架构说明，仅涉及5006搜索服务。
- 验证：service.js 的 node --check、三份 Python 源码 AST 语法检查、UTF-8 无 BOM 和两仓库 diff 检查通过；旧实例45728在空闲状态下通过认证 shutdown 退出，新实例64764已启动，health 返回 success=true、protocol_version=2、eagle_host_pid=43236，模型已加载，进程命令及生命周期日志确认绑定。按用户协作规则未新增、修改或运行测试用例/套件；未主动关闭 Eagle，实际退出全过程及索引中退出尚未验证。
- 边界：当前服务已加载修复，后续自动拉起使用更新后的后端；未修改素材、索引或个人配置，保留已有及并行出现的工作区修改，未提交或推送。

### TASK-20261030-009 — 移除搜索中的跨视频去重

- 状态：ready-for-human
- 目标：按用户要求删除搜索中的跨视频去重，避免该阶段拖长搜索等待。
- 修改：移除设置页及主题编辑器的去重开关、阈值和接线；文本请求不再传去重参数，使用后端默认关闭行为。旧配置字段读取时丢弃，后续保存不再写入；新搜索条件及旧主题更新、编辑按当前白名单忽略去重字段。已有主题结果不自动改写，独立手动查重扫描及原视频拖出合并保留。
- 验证：6 个修改脚本 node --check、diff 检查通过；静态核对新搜索与主题更新共用 Api.search，后端 use_dedup 缺省为 false。按协作规则未新增、修改或运行测试用例/套件，未实际重搜“眼泪”或进行 Eagle 宿主验证。
- 边界：需重载插件生效；未修改共享后端、个人配置、真实库或主题，保留既有工作区修改，未提交或推送。

### TASK-20261030-008 — 左栏恢复上次文件夹折叠状态

- 状态：ready-for-human
- 目标：每次打开插件时，左侧文件夹沿用上次展开或收起的状态。
- 修改：分类折叠偏好按素材库独立、即时保存，初始化左栏前读取，换库读取对应记录；兼容原有浏览位置中的折叠记录，避免浏览恢复及延迟保存阻止偏好落盘。保留查找时临时展开的行为。
- 验证：warehouseNavigation.js 的 node --check 与 diff 检查通过；静态核对初始化、点击保存、首次显示和换库入口。按协作规则未新增、修改或运行测试用例/套件，未进行 Eagle 宿主交互验证。
- 边界：需重载插件生效；未操作真实库、个人配置或后端，保留既有工作区修改，未提交或推送。

### TASK-20261030-007 — 重整备份与回收站弹窗

- 状态：ready-for-human
- 目标：修复截图中表单、说明及恢复按钮堆叠的界面，沿用 Eagle 配色与现有操作。
- 修改：增加独立标题、滚动内容和固定底栏；清理策略分组，回收站与历史版本使用数量标记、双行信息和右侧对齐按钮，长列表限高滚动。导入、导出及遗留锁维护收纳至折叠区，保留原业务接线、跨库校验、恢复确认和忙碌保护；适配夜间模式及窄窗。
- 验证：warehouse.js 的 node --check 与 diff 检查通过；独立 Edge 使用实际弹窗函数及 CSS、隔离示例内容查看 1320px 浅色、480px 夜间和 360px 展开的维护区域，截图已检查，360px 内容无横向溢出。按协作规则未新增、修改或运行测试用例/套件。
- 边界：需重载 Eagle 插件查看实际效果；未操作宿主、真实仓库、个人配置或后端，保留本地截图，未提交或推送。

### TASK-20261030-006 — 发布弹窗居中与筛选菜单定位修复

- 状态：ready-for-human
- 目标：按用户要求，将 TASK-20261030-004～005 的源码与说明提交并推送到既有 master，保留历史。
- 范围：AGENT.md、AGENTS.md、css/style.css、js/plugin.js、js/warehouseNavigation.js；排除本地 UUID 截图，不涉及个人配置、真实库或后端。
- 发布前核对：fetch 后 HEAD 与 origin/master 均为 285dd19，无落后或待推送提交；diff 与凭据模式检查通过，两个修改脚本 node --check 通过；未新增、修改或运行测试用例/套件。
- 边界：需重载 Eagle 插件验收实际弹窗和菜单位置，本次不操作宿主或真实数据。

### TASK-20261030-005 — 修复右侧筛选展开框越界

- 状态：ready-for-human
- 目标：修复截图中筛选菜单偏到窗口右侧、内容被裁切的问题。
- 原因：主工作区 container-type:inline-size 改变后代 fixed 定位参照，而筛选菜单使用窗口坐标，造成额外的左栏宽度偏移。
- 修改：移除主工作区尺寸容器，改由 ResizeObserver 按实际宽度切换原有 ≤640px 窄窗布局；保留菜单窗口限位，并在工作区调宽和横向滚动时重新定位。共用的固定定位右键菜单也恢复窗口参照，不改搜索或筛选语义。
- 验证：两个修改脚本 node --check、diff 检查通过；静态核对 fixed 菜单祖先、定位计算及布局观察入口。按协作规则未新增、修改或运行测试用例/套件，未进行 Eagle 宿主交互验证。
- 边界：需重载插件后验收实际展开位置；保留同时出现的弹窗居中改动和本地截图，未操作真实库或后端，未提交或推送。

### TASK-20261030-004 — 搜索范围与设置弹窗页面居中

- 状态：ready-for-human
- 目标：搜索范围和设置在页面中央展开。
- 修改：恢复原生 dialog 被全局样式清除的自动外边距，使弹窗在整个页面水平、垂直居中；搜索范围与设置增加视口宽高限制及内部滚动。
- 验证：静态核对两处 showModal 入口、样式级联与视口尺寸约束，diff 检查通过；按协作规则未新增、修改或运行测试用例/套件，未操作 Eagle 宿主或真实库。
- 边界：需重载 Eagle 插件查看实际效果；未提交或推送。

### TASK-20261030-003 — 发布左栏、多层分类及本轮未发布改动到 GitHub

- 状态：ready-for-human
- 目标：按用户要求，将当前插件改动提交并推送到既有 master，保留历史。
- 范围：包含 TASK-20261027-016～017、TASK-20261030-001～002 的源码、已有相关验证脚本及说明，共 17 个文件；不包含本地 UUID 截图、个人配置、日志、仓库数据或打包产物，不涉及共享后端。
- 发布前核对：fetch 后 HEAD 与 origin/master 均为 8c49ca0，无落后或待推送提交；候选文件凭据模式扫描无命中，diff 检查通过。
- 验证：12 个修改或新增的 JavaScript 文件通过 node --check（含已有验证脚本的静态语法检查）；本次未新增、修改或运行测试用例/套件。此前各任务的验证边界继续有效。
- 边界：发布后仍需在 Eagle 重载并验收真实分类树、浏览位置恢复及管理操作；本次不操作宿主、真实库或后端服务。

### TASK-20261030-002 — 左栏列出现有主题与多层分类文件夹

- 状态：ready-for-human
- 目标：左侧直接显示当前已有内容，归类的主题置于文件夹下，支持多层子文件夹展开。
- 修改：左栏初始化即读取分类与主题，不再等待首次窗口显示事件；显示时同步当前库。分类增加可选 parentId，旧分类保持根目录；左栏按层级缩进、独立折叠，查找保留祖先路径并展开，父分类计数与列表包含子分类主题。管理分类支持选择上级新建、修改名称及移动，阻止自身/后代循环和同级重名；删除只将直属主题归未分类并提升子分类，同名冲突拒绝写入。分类选择、筛选、卡片与收录目标展示完整路径，兼容跨级同名，保留旧存档与备份结构。
- 验证：修改的四个脚本 node --check 及 diff 检查通过，静态核对初始渲染入口、父子关联与持久化调用；按协作规则未新增、修改或运行测试用例/套件，未进行 Eagle 宿主及真实数据交互验证。
- 边界：需重载 Eagle 插件后验收真实分类树及管理操作；不改 Eagle 文件夹或素材，保留既有工作区修改，未提交或推送。

### TASK-20261030-001 — 仓库左侧常驻导航与默认恢复浏览位置

- 状态：ready-for-human
- 目标：仓库像 Eagle 文件夹栏一样向整个界面左侧延伸，交界处可拖拽调宽，重新进入默认上次浏览位置。
- 修改：新增全高分类/主题导航，支持展开/收起、查找、常用主题及直接打开；右侧承载原搜索、主题与预览，「全部主题」保留批量整理。栏宽持久化，支持指针与键盘调整；窄窗约束宽度，极窄时仅右侧横向滚动。最近页面、主题位置/视图/本地筛选、仓库条件与位置、左栏折叠/查找/位置按库保存，打开主题直接恢复；兼容 serviceMode 开窗重置范围后的恢复，迟到导航及恢复中间状态受保护。全局文件夹范围仍在重开时重置，不改 Eagle 文件夹或主题数据。
- 验证：修改的三个脚本 node --check、diff 检查通过；独立 Edge 使用示例内容查看 1100/700/480px 深浅色布局，确认全高左栏、右侧卡片/列表及窄窗布局。按本次协作规则未新增、修改或运行测试用例/套件，未操作真实 Eagle 宿主或素材库。
- 边界：需重载 Eagle 插件后验收拖拽及真实主题的重开恢复；未保存搜索结果仅在后台驻留会话内保留，重载后返回新搜索入口。保留既有工作区修改，未提交或推送。

### TASK-20261027-017 — 单素材右键排除最小文件夹与本次打开的全局范围

- 状态：ready-for-human
- 目标：单素材右键可排除所属最小子文件夹，搜索范围本次打开内全局记忆，重新打开默认整个库。
- 修改：普通搜索和主题共用右键入口，按最新素材归属和文件夹树定位最深归属；多分支归属列出路径选择，未分类/失效素材拒绝、多素材禁用。排除累加且包含子文件夹，指定/跟随范围内追加排除保持原包含条件。范围独立于主题及搜索返回快照，立即筛选当前结果、后续搜索前重算，不修改 Eagle 素材或主题；关闭重开（含 serviceMode 的 onPluginShow）及换库重置。范围仅内存保存，旧配置中的范围不恢复，保存设置/历史时不写入范围；扩大范围需重新搜索以取得此前未返回的结果。保留已有夜间模式与介绍配图修改。
- 验证：searchRecipe、eagleBridge、warehouseNavigation、searchReliability、reliability、ui 通过，修改脚本语法检查通过；独立 Edge 的新增会话范围、原范围、统一筛选及结果选择/主题移除定向 smoke 通过，覆盖父子归属、多分支选择/取消、累加、包含差集、空范围、未分类、跨页共用、迟到读取保护及重开清空。范围修改零新增搜索与零主题写入，360px 右键菜单截图已检查；修正现有移除 smoke 切换菜单前未收起筛选菜单的操作步骤。
- 边界：需重载 Eagle 插件生效；未操作宿主、真实库、个人配置或后端，未提交或推送。

### TASK-20261027-016 — 设置中增加夜间模式

- 状态：ready-for-human
- 目标：在设置中增加夜间模式，采用用户参考图的 Eagle 深灰配色。
- 修改：设置顶部新增外观选择，提供跟随 Eagle / 夜间模式 / 浅色模式；默认兼容原有跟随行为，保存成功立即应用并持久保留，取消或写失败不改变外观。共用 CSS 变量调整背景、输入框、文字与边框，原生控件同步浅深色；切换不重建结果和播放器。
- 验证：现有 reliability、ui 单元及脚本语法检查通过；独立 Edge 定向 smoke 通过保存、重新读取配置、宿主主题事件、手动模式保护、取消及写失败保护，确认无新增搜索且保留结果 DOM；1100/480px 外观截图已检查，diff 检查通过。
- 边界：需重载 Eagle 插件后在「设置 → 外观」选择夜间模式并保存；未操作宿主、真实库、个人配置或后端，保留同时进行的项目介绍与配图改动，未提交或推送。

### TASK-20261027-015 — 补充 GitHub 项目技术介绍与配图

- 状态：ready-for-human
- 目标：在 README 介绍整体使用的技术，配合架构与流程图，按用户要求不使用个人素材库截图。
- 修改：增加项目概览、前后端技术表、索引与查询流程、可选模型说明；新增两张独立 SVG 示意图，区分默认内容自适应选帧、可选 DINOv3 / MiniCPM 及外部 DeepSeek API。
- 范围：仅修改项目介绍与相关配图、任务记录，不改产品逻辑，不发布本地素材库截图。
- 验证：两张 SVG 经 Edge 无头渲染并逐图检查，文字、节点与连线无裁切；SVG XML 与 UTF-8 无 BOM 检查、README 本地链接和 diff 检查通过。纯文档修改未重复运行产品测试。

### TASK-20261027-014 — 发布本轮插件改动到 GitHub

- 状态：ready-for-human
- 目标：按用户要求把当前插件源码、测试与开发记录提交到既有 master 并推送 origin，保留历史。
- 范围：提交 TASK-20261027-001～013 的全部改动（18 个已跟踪文件）及 `tests/ui.test.js` 的过时断言修正；本地截图（未跟踪的 UUID PNG）、`config.json`、`service.log`、`saves/`、`warehouse/` 与打包产物继续排除。不涉及共享后端仓库。
- 发布前核对：fetch 后 HEAD 与 origin/master 均为 c2be0a4，无落后或待推送历史；diff 凭据模式扫描（sk-/ghp_/私钥/api key/password）无命中。
- 验证：32 个单元测试文件全部通过；`ui.test.js` 原断言 `video.poster = Api.previewUrl` 自 TASK-20261026-013 起已失效（现改为复用已加载场景缩略图、已解码同源播放器移除 poster），改为断言 `matchThumbnails.get(match)` 与 `if (poster) video.poster = poster;`，未改产品行为。改动脚本 `node --check` 通过。
- 边界：本机只装了 `@playwright/mcp`，没有 `playwright` 库，`tests/warehouse.smoke.js` 未执行；发布不代表 Eagle 宿主内框选、右键菜单、分类选择器等交互已完成真机验收，仍需重载插件确认。

### TASK-20261027-013 — 合并搜索选项与筛选

- 状态：ready-for-human
- 目标：用统一筛选入口汇总原搜索选项和结果筛选，新搜索及仓库主题均可使用。
- 修改：移除独立搜索选项与结果栏重复筛选，统一移至工具栏；包含阈值、文件夹范围、时间、视频名、标签、时长和人工评分状态。新搜索保留搜索前条件，主题新增本地阈值和文件夹包含/排除，时间移入同一菜单；条件按主题会话保存，清除可恢复全部快照，切回新搜索恢复独立条件，不改主题存档或全局配置。菜单窄窗定位限界；异步范围校验主题、库、导航及取消。
- 验证：现有Edge脚本增加统一入口定向分支，验证空搜索入口、阈值筛空恢复、文件夹排除与组合、时间/清除、主题切换及新搜索恢复、零新增搜索与零存档写入；1100/360px菜单不越界。原范围和紧凑布局定向回归、searchRecipe/searchReliability/warehouseNavigation、语法及diff检查通过。
- 边界：需重载Eagle插件；未操作宿主或真实库、后端，保留工作区其他修改，未提交或推送。

### TASK-20261027-012 — 结果左键选择与完整右键整理菜单

- 状态：ready-for-human
- 目标：普通搜索及主题结果统一左键单选、Ctrl+左键多选、Shift+左键连续多选，右键提供所有整理所选操作。
- 修改：单击卡片替换选择，Ctrl切换单项，Shift沿当前显示顺序追加范围；双击打开预览，保留悬停播放与原视频拖出。右键已选卡片/结果空白处保留多选，未选卡片先单选；复用顶部整理菜单的同一按钮和业务接线，保留主题操作显隐及禁用保护。菜单限制视口位置，关闭后恢复顶部入口布局，并在滚动、重绘、失焦等场景收起。
- 验证：既有独立Edge选择定向回归通过，覆盖单选替换、Ctrl增减、正反向/跨批次/分组排序范围、多选不切预览、普通搜索及主题菜单内容、菜单标签入口与主题移除、写失败保留选择及跨库保护；360px两种预览布局菜单不越界，截图检查完成。预览和拖拽定向回归、searchReliability、修改脚本语法及diff检查通过。
- 边界：需重载Eagle插件生效；未操作真实库、宿主或后端，保留其他工作区修改，未提交或推送。

### TASK-20261027-011 — 新搜索与仓库主题支持排除文件夹

- 状态：ready-for-human
- 目标：在现有文件夹范围中增加排除一个或多个文件夹。
- 修改：新搜索范围与主题条件编辑器新增排除模式，递归排除子文件夹，任一归属命中即排除；范围差集与导入日期取交集后传给搜索服务。配置、主题快照、回填及更新重放保留排除条件，换库重置全局范围，空选择拒绝应用、失效目录提示重选、全部排除保持零候选。既有人工收录仍按主题更新规则保留。
- 验证：为新增范围语义在现有searchRecipe/reliability及warehouse.smoke中补充必要回归；多目录并集、子目录、多归属、未分类素材、日期交集、空范围、配置持久化、主题保存回填和更新通过。独立Edge定向交互通过，现有eagleBridge/searchReliability及修改脚本语法、diff检查通过。
- 边界：需重载Eagle插件使用；未操作宿主、真实库、个人配置或共享后端，保留原工作区修改，未提交或推送。

### TASK-20261027-010 — 移除仓库重复返回入口

- 状态：ready-for-human
- 目标：删除仓库页「返回搜索」，将「备份 / 回收站」留在页头最右侧。
- 修改：删除按钮及事件绑定，沿用页头操作区右对齐；统一使用顶部「新搜索」，同步现有浏览器脚本入口及架构说明。
- 验证：warehouseNavigation回归、修改脚本语法与diff检查通过；静态确认操作区margin-left:auto且只保留备份按钮。当前Node环境未找到playwright，未执行浏览器smoke；需重载Eagle插件查看效果。保留工作区其他修改，未提交或推送。

### TASK-20261027-009 — 收紧仓库页头与筛选栏留白

- 状态：ready-for-human
- 目标：按截图缩小仓库顶部标题、筛选区域的上下留白。
- 修改：页顶内边距20→10px、区块间距16→8px，标题22px并收紧行高/下间距，筛选面板内边距12→8px；窄窗同步收紧。沿用工作区已完成的备份按钮移至页头和删除常驻说明行改动。
- 验证：独立Edge读取真实HTML/CSS检查1100/480px，相关输入/按钮可见且不溢出；宽窗筛选栏高52px，截图已检查，diff检查通过。未操作Eagle或真实库，重载插件生效，未提交或推送。

### TASK-20261027-009 — 仓库备份入口上移与说明精简

- 状态：ready-for-human
- 目标：将备份/回收站移到返回搜索旁，删除占空间的功能说明。
- 修改：页头统一放置备份/回收站与返回搜索，沿用原回收站事件；删除筛选面板第二行及框选操作说明，选中计数移入筛选行且为空时隐藏。窄窗页头允许换行。
- 验证：现有独立Edge布局定向smoke、warehouse.js语法和diff检查通过；1100/480/360px定点布局检查确认两按钮同排且不越界、无旧说明行，未选中计数隐藏。需重载Eagle查看宿主效果，未提交或推送。

### TASK-20261027-008 — 收紧仓库卡片留白

- 状态：ready-for-human
- 目标：按用户截图收紧主题标题、统计信息及底部操作区的空白。
- 修改：取消标题两行最小高度及信息区固定最小高度，缩小内边距和文字间距；操作区上下内边距从8px减为4px，卡片按内容高度排列，避免同排拉伸造成底部空白。封面比例与现有交互保持。
- 验证：独立Edge样例覆盖9张卡片、560/800/1100px及卡片/列表视图，无横向溢出、按钮裁切或卡片压缩；单行标题不占两行、底部无多余空白，截图与diff检查通过。需重载Eagle插件查看实际效果，未操作真实主题或素材。

### TASK-20261027-007 — 主题与重复搜索的预览图缓存及可调上限

- 状态：ready-for-human
- 目标：分析预览图实际空间，复用经常浏览的图片；按用户补充要求默认5000张/128MB，并在设置中可调。
- 证据：只读统计后端temp/previews的578张JPEG，共4.79MiB，平均8.49KiB、中位7.92KiB、P95为16.60KiB、最大22.57KiB。后端已按路径/帧号缓存文件，前端重绘仍重新赋HTTP图片地址并排队，缺少跨主题/搜索的明确会话缓存。
- 修改：ThumbLoader增加成功解码后的原始图片data URL缓存、完整URL键及在途请求合并；缓存命中直接显示，未命中仍懒加载/六并发，失败不缓存并保留原生/备用图路径。按最近访问淘汰，以条数与字符串数据预算双限约束，不持有离屏DOM或解码位图。设置新增张数0～50000和内存0～1024MB，默认5000/128，保存成功立即应用，调小立即淘汰，任一为0关闭；原配置兼容默认值。
- 验证：现有thumbnailLoader/reliability回归覆盖重复/在途/换页复用、帧/库/服务隔离、LRU条数及字节限制、失败重试、关闭/恢复和配置校验持久化；searchReliability回归及脚本语法通过。独立Edge真实JPEG检查首次18张18请求，再次显示新增0请求，最大并发6，原始JPEG字节不变。设置定向smoke通过默认值、保存即时应用、重开回填及写失败保护，截图已检查。
- 边界：128MB限制缓存数据估算，不含浏览器页面/解码内存；重载插件清会话缓存，已有后端JPEG磁盘缓存保留。需重载Eagle插件生效；未操作宿主、真实主题/索引或共享后端，未修改个人配置，未提交或推送。保留其他工作区修改。

### TASK-20261027-006 — 分类现场新建与最近使用选择

- 状态：ready-for-human
- 目标：修改分类时可直接输入新建，并按最近使用顺序选择已有分类，无需先到管理分类创建。
- 修改：批量分类、保存及编辑主题共用自绘选择器，支持搜索、两列分类、最近使用、方向键与Enter；输入新名称可直接确认。新分类与主题变更一次提交，同名复用，取消/写失败/全冲突不遗留分类；成功应用后按库持久记住最近100个分类ID，删除/改名按当前分类列表呈现。保留工作区同时进行的布局及框选/删除改动。
- 验证：现有archiveStoreBatch增加必要原子提交回归，验证新建/编辑/批量、同名、全冲突、写失败与重试；archiveStore原有测试通过。独立Edge分类定向smoke通过，覆盖键盘、取消、新建、最近顺序、同名、失败重试、主题编辑、跨库保护和零搜索请求；360px窄窗无溢出，浅色/深色截图检查完成，弹窗居中；语法与diff检查通过。
- 边界：最近使用从新版成功应用分类开始累计；需重载Eagle插件验收。未操作宿主、真实库、后端或原素材，未提交或推送。

### TASK-20261027-005 — 收紧结果卡片标题留白

- 状态：ready-for-human
- 目标：按截图略微缩小单个结果卡片文字区域的上下空挡。
- 修改：文字区域上下内边距由8px改为6px，随后按用户截图反馈进一步收紧为5px；标题与时间行间距由4px改为3px，字体、横向内边距和缩略图尺寸保持原样。
- 验证：定点核对共用卡片DOM及样式，diff检查通过；需重载Eagle插件查看实际效果。保留既有工作区改动，未提交或推送。

### TASK-20261027-004 — 结果右键多选与 Shift 连续选择

- 状态：ready-for-human
- 目标：按用户最终要求，结果卡片右键切换选择，Shift+左键批量连续选择，移除操作集中在「整理所选」。
- 修改：普通搜索与主题统一右键选中/取消，删除主题结果右键移除菜单及接线；沿用「整理所选 → 从主题移除」。范围取当前筛选、排序、分组后的显示顺序，追加选择且涵盖分批加载；普通点击/单项勾选设定起点，清空或重绘重置，Shift选择不切换预览。
- 验证：独立Edge定向smoke通过，覆盖正反向选择、右键取消、复选框范围、跨加载批次、排序分组及视图重置；原有主题移除回归覆盖失败保留选择、撤销/恢复、持久排除及跨库保护。searchReliability、修改脚本语法与diff检查通过。
- 边界：需重载Eagle插件体验；未操作宿主、真实主题或原素材，保留工作区其他改动，未提交或推送。

### TASK-20261027-003 — 仓库空白框选与右键批量管理

- 状态：ready-for-human
- 目标：移除跨主题比较及仓库顶部批量分类按钮，支持空白区域拖拽多选，右键修改分类或删除所选主题。
- 修改：仓库和主题管理删除比较入口，保留片段归属；卡片/列表使用Pointer Events框选、内容坐标及边缘自动滚动，Ctrl/Shift追加，Esc/失焦/导航取消，空白点击清空。右键卡片或空白处保留多选，批量删除先确认，再校验所选主题版本并一次提交到回收站；失败保留选择，冲突要求重新核对，跨库拒绝写入，不删除Eagle原素材。
- 验证：独立Edge定向交互通过，覆盖两种视图的真实鼠标框选、取消/追加/滚动、空白右键、分类、删除取消/成功/写失败重试/部分冲突/跨库保护；既有archiveStoreBatch扩展验证一次提交、资源引用保留、冲突和恢复，archiveStoreTrash及warehouseNavigation通过，语法与diff检查通过。已与工作区同步出现的分类选择器改动兼容并复跑相关检查。
- 边界：未操作Eagle宿主、真实主题或原素材；需重载插件验收。保留工作区其他改动，未提交或推送。

### TASK-20261027-002 — 整理仓库页面列表与操作布局

- 状态：ready-for-human
- 目标：按用户截图美化仓库页面，解决列表行留白过大、右侧按钮竖排及“更新结果”折行。
- 修改：列表改为可收缩内容列和横向操作列，常规行高98px；640px以下操作移到第二行。封面128×72，分类移到标题旁，统计使用千位分隔，标题/数量/更新时间分层。筛选与批量操作收纳到统一面板，备份放入操作行，视图切换使用SVG图标。选中边框不再挤动布局，浅色/深色与卡片视图沿用现有配色。
- 验证：独立Edge布局样例覆盖1100/800/480px，按钮不换行、不裁切、无横向溢出；列表/卡片及深色截图已检查，多选、筛选、编辑入口通过。现有WAREHOUSE_LAYOUT_ONLY定向回归通过，覆盖菜单、详情布局、筛选、导航、原视频拖拽及主题比较；js语法和diff检查通过。临时验证使用隔离样例数据，原素材缩略图只读，未修改真实主题或素材。
- 交付：需重载Eagle插件查看新界面；保留上轮预览修复及原有截图，未提交或推送。

### TASK-20261027-001 — 修正预览进度误判与批量拖拽重复文件检查

- 状态：ready-for-human
- 目标：按用户要求尝试解决预览等待和拖拽相关问题，修复上一轮已复现的缺陷，保留原文件、画质和片段开头定位。
- 证据：旧停滞检测在seek前记录currentTime，再用绝对差判定播放，导致0→10.08秒定位未播放即撤销检测，以及0.44→0.208秒后实际推进约0.44秒仍误重载。拖拽对同视频10000个片段执行10000次同步stat后才去重。均已用真实模块内存复现。
- 修改：用seekPending隔离定位及seeked前的timeupdate，定位后建立播放基线；持续监测真实正向推进，每次推进续期1.5秒无进度期限。超时先复核实际时间、暂停及结束，waiting不覆盖尚未记录的推进；保留单次原文件重载、迟到回调保护及逐帧暂停。拖拽逐片段验证身份后按文件去重，每个唯一文件只stat一次。诊断采样改为从首次playing起计时。
- 验证：在现有测试增加必要回归，先确认旧代码失败；修复后searchReliability通过，覆盖seek跳转、正常播放跨过旧时间、waiting先于timeupdate、旧超时、恢复后再停帧以及原有暂停/切换/逐帧保护。独立Edge预览和拖拽定向smoke通过，同版本Electron22.3.7/Chromium108预览定向smoke通过；同源接管保持同一播放器、一次源加载，媒体失败与拖出均无切片请求。语法和diff检查通过。
- 边界：本轮修复可复现的进度判定及恢复错误，不宣称已解决Eagle内部首次seek后解码/呈现停滞。需重载实际Eagle插件验收原素材；未操作宿主Eagle、真实库/索引或共享后端，未提交或推送。

### TASK-20261026-018 — 发布原视频预览与拖拽简化改动到 GitHub

- 状态：ready-for-human
- 目标：按用户要求，将当前插件源码、相关测试与开发记录提交到既有master并推送origin，保留历史。
- 范围：包含TASK-008～017的未发布预览加载/恢复改进、顶部预览调高、仓库显隐修复及片段准备/转码移除；仅提交插件仓库14个已跟踪文件，本地截图、个人配置、服务日志及运行数据不提交，不涉及共享后端仓库。
- 发布前核对：fetch后HEAD与origin/master一致，无落后或待推送历史提交；候选文件凭据模式扫描无命中，diff检查通过。沿用TASK-017已完成的单元、语法及独立Edge/Electron定向验证，不重复运行无改动的测试。
- 验收边界：发布不代表Eagle宿主持续停帧的根因已解决；仍需重载插件加载本轮原视频直播放逻辑并验收实际体验。

### TASK-20261026-017 — 删除片段处理选项，拖出与预览统一使用原视频

- 状态：ready-for-human
- 目标：按用户明确要求，不再提供完整视频/片段选择或准备片段；拖出直接交付完整原视频，检查取消片段处理后的预览效率。
- 修改：删除插件Api.clipUrl/prepareEditClip、editClipDirectory默认配置/验证及旧片段按钮样式。主预览与主题比较预览删除全部get_clip回退，所有点击预览只读取原文件；原生错误直接提示，主预览停滞1.5秒仅load原文件一次，再停滞1.5秒终止，不再启动转码等待。封面错误仍检查MediaError，暂停/逐帧/音量/静音/速度/同源接管与片段开头定位保留。截图始终按原视频时间，不再使用转码偏移。拖出保留完整原视频和已选素材去重，不生成新视频。
- 范围：后端是姊妹插件共用服务，保留其接口及已生成文件，本插件源码与index.html已没有get_clip/prepare_edit_clip/clip_file调用或对应客户端定义；未改个人配置、素材、索引或后台服务。缩略图和封面JPEG属于已有显示/截图功能，不切割视频。
- 效率结论：可消除TASK-016中切片转码额外约4.9秒等待；原先原生已正常播放的路径仍直接读同一文件，不能宣称普遍提速或宿主最初停帧已经解决。不支持的编码失去自动转码兼容，会直接提示在Eagle打开原视频，仍可拖出完整素材。
- 只读实测：冰海_40实际H.264，关键帧间隔约1.251秒，定位7.09秒需从约6.256秒恢复约20帧；直接播放仍需解码。独立Electron22.3.7原文件、同一170帧位置起播约786ms，1秒采样媒体推进约0.933秒、rVFC回调14次，全程无切片或服务请求。此为独立窗口样本，不与宿主原8秒等待作严格提速比；真实Eagle流畅度仍需加载新版验收。
- 验证：searchReliability/api/reliability现有单元通过；修改脚本语法与diff检查通过；独立Edge预览、拖拽、主题比较定向smoke以及Electron22.3.7预览定向smoke通过。回归覆盖源视频报错/超时后停止且不切源、不请求切片、快速点击/同源/逐帧/媒体偏好、封面错误、原文件拖出/去重/失效/跨库保护；监测媒体网络请求与前端fetch，两类均为零片段生成请求。
- 交付：需重载Eagle插件生效；沿用不操作宿主桌面的限制。仅保留本轮必要改动与已有工作区修改、截图，临时验证脚本已清理，未提交或推送。

### TASK-20261026-016 — 核查拖出原视频是否导致后台切片和预览卡顿

- 状态：ready-for-human
- 目标：按用户提出的因果假设，核查拖拽、预览、后端切片的全部当前调用入口及实际运行证据；本轮只调查，不改播放策略。
- 结论：当前MediaDrag仅在dragstart校验库、素材与文件并去重，随后把item.filePath交给eagle.drag.startDrag，无网络、切片或预生成。Api.prepareEditClip保留兼容定义但无当前前端调用者；index.html无准备片段入口。后端prepare_edit_clip/clip_file/export均为请求触发，没有后台预切调度；服务预热只加载检索模型。当前配置autoIndex=false，持久片段目录未配置。
- 实际日志：保留的service.log内POST /api/v1/prepare_edit_clip、/api/v1/clip_file、/api/v1/export、/export_clips均为0。10月26日15～16时段有194个get_preview和2个get_clip；前者只在缓存缺失时抽一张JPEG，后者才生成H.264视频。当前temp/clips只有对应15:48:18和16:08:48的2份成品，不是全主题预切。
- 最新真机时序：16:00后15次大预览，6次native、8次takeover、1次clip。“冰海_40”16:08:40.437先走原文件，1501ms重载，3003ms回退，7902ms取得转码元数据并请求播放，7971ms playing；后端16:08:48返回get_clip 206，对应成品16:08:47～48落盘。说明转码增加约4.9秒等待，发生在原视频停滞之后，不是拖出任务预先切片造成首次停帧。
- 缩略图/进程边界：该次卡顿前最后一批缩略图请求到16:08:02，16:08:35～55服务请求仅get_clip与health；没有同期抽帧请求证据。检查进程的时点无ffmpeg/ffprobe，不能据此排除历史瞬时进程；不能把未知首次停帧根因写成已排除所有资源竞争。
- 验证：沿用现有WAREHOUSE_DRAG_ONLY独立浏览器smoke通过，覆盖原视频路径、已选去重、零片段生成请求、文件失效和跨库保护。未操作Eagle窗口、触发真实素材转码/导出/索引、重启服务或改后端源码。源视频首次停滞根因仍待TASK-015继续核验。
- 涉及文件：仅AGENTS.md追加核查记录，保留工作区此前修改和截图，未提交或推送。

### TASK-20261026-015 — 真机停帧核对与预览起播、恢复优化

- 状态：ready-for-human
- 目标：本地素材悬停即尽快播放，展开后持续流畅；用户强调不能以隐藏缓冲提示或缩短超时替代解决停帧。
- 真机证据：已取得 TASK-014 日志。多个 takeover 在 seek 后等待约 300～757ms；Summer Ghost 在界面 rAF 最大间隔约34ms时，视频约2秒只有2帧并反复 waiting；另一次原视频停滞10秒，转码约4.6秒后起播。playing/play Promise 成功不等于持续播放，旧恢复逻辑会过早撤销停滞检测。
- 修改：悬停去掉80ms意图等待，元数据定位后立即请求play，不等seeked；展开封面复用已加载卡片缩略图或Eagle缩略图，不再额外请求抽帧。停滞按实际累计播放进度解除，playing或一帧进展不解除；原生停滞1.5秒先load原文件一次，再停滞1.5秒才转码，迟到回调按代次隔离。短暂waiting延迟200ms显示提示；正常播放、暂停、切换和逐帧清理旧等待。保留片段开头定位、音量/静音/速度、源视频及画质。
- 核验：只读核对真实媒体元数据，不能按文件名中的HEVC字样推断实际编码；多数样例实际为H.264，Summer Ghost为10-bit HEVC。4份日志同源视频在独立Electron22.3.7中冷开/接管正常出帧，Look Back和ユノ两秒约46～48帧；短素材结束时帧数较少，不能误算成停帧。CDP记录使用D3D11VideoDecoder。Eagle自身源码先使用原生video并保留缩略图，另有MPV回退，不直接等同于插件当前原生路径。
- 验证：现有searchReliability单元、脚本语法/diff通过；独立Edge及Electron22.3.7的预览定向smoke通过，覆盖悬停复用、同源定位、快速点击、逐帧、媒体偏好及封面错误。Edge合成样例本轮约141ms出画面，只说明该样例，不代表Eagle真机提速结果。
- 未解决/依赖：真机宿主内的具体停帧根因仍未确认，不能据独立窗口正常就宣布修复。需重载插件后验证；未操作既有Eagle窗口、库、索引或后端服务。保留诊断并补充currentTime、buffered、networkState、seeking与采样实际时长/推进量，便于区分文件供给与解码/呈现停滞。
- 涉及文件：js/search.js、现有预览测试、README.md、AGENT.md、AGENTS.md。保留已有修改及截图，未提交或推送。

### TASK-20261026-014 — 展开预览卡顿：同版本引擎对照与真机采样

- 状态：needs-info
- 目标：定位“悬停流畅、点开大预览卡顿并总显示正在缓冲预览”的真正原因。TASK-013 的修复确实已在用户手上（`%APPDATA%\Eagle\log.log` 13:07:43 重载插件、附件截图 13:09:42 落盘），因此不能再用“未更新”解释。
- 背景：Eagle 以开发者插件方式直接运行仓库目录（`log.log` 有 `[plugin] Init plugin: D:\eagle-video-semantic-search`），不存在安装副本未更新的问题；Eagle 4.0.0 / Electron 22.3.7 / Chromium 108，渲染进程未开 remote debugging，无法连入调试。
- 对照实验：用官方 electron 22.3.7（`Chrome/108.0.5359.215`，与 Eagle 同版本；`C:\Windows\Temp\electron-22.3.7\runtime`）开 1100×720 可见窗口，加载真实 `css/style.css` 与真实预览 DOM（top 布局、30 张真实缩略图），播放用户截图同一素材（3.378 s、1920×1080、h264、23.976 fps、81 帧、无音轨）：悬停 249×140 静音、面板 420×236 非静音带 controls、面板隐藏时起播再显示、接管（暂停→seek→播放→移入面板→取消静音）、不暂停接管、无卡片面板共 7 例。结果 rVFC 平均帧间隔 40.5–52.3 ms、p95 44.6–83.4 ms、decoded 47–54、dropped 0–3、waiting 0。⇒ 该代码路径（含接管与隐藏起播）在同版本引擎中没有可测卡顿。
- 已排除：音频管线（该素材 ffprobe 只有一条 h264 流）；转码流（用户复现时段后端只有缩略图 `/get_preview` 304，没有任何 `/get_clip` 请求）；静音/非静音与绘制尺寸差异（Edge 156 与 Chromium 108 均无可测差异）；ResizeObserver 回环与每帧 JS 开销；poster 失败回退（TASK-013 已修）。
- 纠错：早前探针把素材名写成“女主睛眼”（睛 U+775B），真实文件名是“女主睁眼”（睁 U+7741），导致 `file://` 媒体普遍报 `MEDIA_ELEMENT_ERROR code 4`、后端 `/get_preview` 500 与 `/get_clip` 404；据此得出的“Chromium 108 媒体管线不稳定”“后端端点缺失”结论作废（后端 `text_search.py:424` `/get_preview`、`text_search.py:446` `/get_clip` 均存在）。
- 现状：改为在真实 Eagle 内采样，临时诊断已写入 `js/search.js:924-1064`（`PreviewDiag`，`mode` 为 `boot`/`preview`/`hover`，追加写入 `%TEMP%\eagle-preview-diag.log`），记录事件序列（`seek`/`playing`/`waiting`/`stall-timeout`/`fallback`/`error`/`error-empty`/`reuse-src`/`src-set`/`paused`/`close`）、rVFC 帧间隔统计、同时段 rAF 间隔统计、`getVideoPlaybackQuality` 掉帧增量、元素尺寸与 `videos` 数量；`closePreview`/`onpause`/`openPreview` 被取代时都会 flush。
- 验收条件：拿到真机记录后能判定 `path`（takeover/native/clip）、是否存在 seek 循环/停滞/回退、rVFC 与 rAF 间隔的高低关系，据此做根因修复；定位完成后移除或降级诊断代码。
- 涉及文件：js/search.js、AGENTS.md。
- 依赖/阻塞：后续已收到真机记录（实际文件在 `C:\Windows\Temp\eagle-preview-diag.log`），分析及后续改动见 TASK-20261026-015；具体宿主停帧根因仍待核验。
- 备注：`node --check js/search.js` 与 `node tests/searchReliability.test.js` 通过；用真实 `require`/`fs` 复用该 vm 夹具有 `boot` 记录落盘验证。临时文件 `D:\eagle-video-semantic-search\tmp-probe-ascii.mp4`、`D:\制作相关\test-copy.mp4`、`D:\制作相关\mad相关.library\probe` 已删除。未提交、未推送。

### TASK-20261026-013 — 点击预览误将封面失败当作媒体失败

- 状态：ready-for-human
- 目标：从根源修复悬停流畅、展开后卡顿/缓冲的差异，保留点击从片段开头播放。
- 背景：用户指出超时恢复没有解决点击后播放卡顿。用截图同一份原视频、完整插件接线和独立Electron22.3.7/Chromium108复现：封面响应失败在video派发error但MediaError为空，旧onerror仍切换get_clip，打断正常原视频；新版Edge未暴露这个兼容差异。
- 验收条件：封面失败不改变媒体源、不启动转码、不停止播放；已解码悬停接管不再请求封面；真实MediaError仍回退，逐帧/同源/快速点击/偏好保护保留。
- 涉及文件：js/search.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载实际Eagle插件生效；未操作用户宿主窗口、修改素材库/索引或启动后端服务。
- 验证补充：最终原视频复测悬停/展开/冷打开2秒约47～48帧，三者0掉帧，播放源保持原文件。测试进程退出，临时脚本已删除；自动审批以blocked by policy拒绝清理本次隔离运行环境目录，C:/Windows/Temp/eagle-preview-runtime-20261026暂留二进制及隔离配置，不影响源码。
- 备注：原视频只读核对为3.378秒1080p H.264、无音轨，排除该素材音频切换。独立运行环境复用本机Eagle二进制、隔离配置及隐藏离屏窗口，原文件只读播放；1127条模拟结果与失败封面响应下，改前悬停2秒约47～48帧，展开0帧并误转码；只加MediaError判断后展开约48帧、0掉帧，完整修复后悬停/展开均约48帧、最大呈现间隔约67ms，展开1掉帧、媒体源保持原文件。已解码同源video移除poster，原生/转码onerror仅处理真实MediaError。3个相关单元文件、脚本语法/diff及同版本Electron完整预览定向回归通过，覆盖接管/冷打开/快速点击/同源/逐帧/偏好、空buffered与封面错误不切源。新增回归在现有文件，保留此前改动及截图，未提交或推送。

### TASK-20261026-012 — 预览无限加载与缓冲提示

- 状态：ready-for-human
- 目标：修复预览持续显示“正在缓冲预览／正在加载源视频”的问题。
- 背景：前轮已移除人为预缓冲，但仍需等待seeked才发出play请求，加载及缓冲无停滞恢复，暂停/结束也未清除提示。
- 验收条件：定位后立即请求播放；源加载/播放停滞有界且只回退一次；暂停、结束、逐帧及切换不遗留等待或自动续播；保留悬停复用和从片段开头播放。
- 涉及文件：js/search.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载Eagle验证用户原素材，未操作宿主桌面、真实素材库、索引或后端服务。
- 备注：定向单元先复现seeking期间未请求play的等待分支；改为元数据后设置currentTime并立即play。源视频停滞10秒回退转码一次，转码停滞30秒显示错误并停止；成功播放/时间推进清理检测，暂停/结束清除提示，关闭/切换/逐帧/回退取消旧等待，播放Promise按尝试编号隔离。单元覆盖超时回退、终止、暂停及迟到回调；3个相关单元文件、脚本语法与diff检查通过。独立Edge合成视频定向回归通过，覆盖悬停/在途接管、同源切换、空buffered、逐帧暂停及缓冲后暂停提示清除；接管定位1次、源加载1次。未复现用户真实文件的宿主加载条件，不将合成验证等同宿主验收。保留已有改动及截图，未提交或推送。

### TASK-20261026-011 — 大预览复用加载与起播延迟

- 状态：ready-for-human
- 目标：修复点击大预览比悬停慢、接管时再次停顿的问题。
- 背景：已有500ms预缓冲策略会人为延后play请求。用户随后明确点击后倒回片段开头是正确行为，已恢复，不再将该定位视为缺陷。
- 验收条件：点击从片段开头播放并复用悬停播放器；快速点击复用在途加载；定位完成立即请求播放；保留逐帧暂停、同源定位、媒体偏好及转码回退保护。
- 涉及文件：js/search.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载Eagle验证用户原素材的实际流畅度；未控制宿主桌面、改动真实素材库、索引或后端服务。
- 备注：取消人工缓冲门槛及定时器，保留浏览器自身缓冲；尚未到元数据也复用播放器；当前大预览卡片不再创建第二个悬停解码器。用户纠正后恢复接管时暂停并定位到片段开头，保留原有两帧偏移。定向单元及独立Edge合成视频顶部模式回归通过，接管定位1次、文件加载保持1次。覆盖快速点击、直接冷打开、同源切换、空buffered、逐帧暂停及媒体偏好；真实素材卡顿原因未完全复现，不把合成样例等同宿主验收。保留已有修改和截图，未提交或推送。

### TASK-20261026-010 — 预览持续缓冲的起播等待

- 状态：ready-for-human
- 目标：修复仓库视频点开后可能一直显示正在缓冲的问题。
- 背景：上一轮起播优化将未来帧及0.35秒前向缓冲设为无限等待门槛；浏览器停止预加载、未满足该条件时不会调用play继续读取。
- 验收条件：预缓冲等待有界；关闭、切换、逐帧和转码回退取消旧等待；保留悬停接管、同源定位和媒体偏好。
- 涉及文件：js/search.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载Eagle插件验证用户原素材；未控制宿主桌面、操作真实素材库、索引或后端服务。
- 备注：可控单元测试先复现首帧后无后续加载事件时永久等待；改为定位后额外预缓冲最多500ms，随后调用play继续加载。定向单元回归通过，覆盖无后续事件起播、关闭/切换/逐帧/回退清理及迟到定时器保护。独立Edge真实合成视频定向smoke通过，保留悬停播放器与音量/静音/速度、同源切换及逐帧暂停，并通过模拟空buffered范围验证能越过门槛实际播放。脚本语法与diff检查通过；宿主中具体触发条件尚未采集，保留此前改动，未提交或推送。

### TASK-20261026-009 — 仓库半屏与搜索内容串页

- 状态：ready-for-human
- 目标：修复进入仓库后仅显示半屏，下半屏仍出现主题结果或空搜索提示的问题。
- 背景：截图对应顶部预览模式的布局样式覆盖仓库页面显隐规则，使仓库与结果工作区同时参与布局。
- 验收条件：仓库独占工具栏下方剩余高度，主题栏/结果/空提示均隐藏；返回后恢复原预览模式，不改搜索及主题数据。
- 涉及文件：css/style.css、tests/warehouse.smoke.js、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载Eagle插件查看实际宿主效果，未操作真实素材、索引、后端服务或宿主桌面。
- 备注：改前独立Edge回归确认进入仓库时工作区computed display仍为grid；将页面隐藏规则提升为!important后，定向布局smoke通过，覆盖具体主题→顶部模式→仓库、仓库占满剩余高度、返回恢复Grid、空搜索→仓库不残留空提示。脚本语法及diff检查通过。保留前轮预览修改和本地截图，未提交或推送。

### TASK-20261026-008 — 预览启动优化与顶部高度拖动

- 状态：ready-for-human
- 目标：减少悬停等待与点击后短暂停顿，支持上下拖动顶部预览分隔线，统一菜单和普通按钮尺寸。
- 背景：用户反馈悬停约1秒才播放、点击后先播放几帧再停顿，并要求预览/素材之间可上下调高及修正下拉标记撑大按钮。
- 验收条件：悬停提前加载，点击复用已就绪播放器，同源切片段不重载；定位及首段缓冲后才起播，不干扰逐帧、音量/静音/速度与转码回退；横线可上下调高并同步缩放画面、保存偏好、缩窗给列表留空间；菜单与普通按钮等高。
- 涉及文件：js/search.js、js/plugin.js、index.html、css/style.css、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载Eagle，用原素材复测真实冷读/解码效果；本轮未操作宿主桌面、真实素材、索引或后端服务，未创建提交或推送。
- 备注：使用diagnose定向核验，改前复现首帧数据即调用play、悬停转点击二次加载；12秒720p/长GOP合成视频旧悬停约400ms，修改后多次约140～152ms，源加载由2次变1次，仅为合成样例。悬停进入即加载、80ms确认播放意图；主预览preload=auto，初次定位后等待未来帧和至多0.35秒前向缓冲。接管同源悬停video、复用同源主video，媒体回调统一清理，迟到与逐帧保护保留。上下拖动使用pointer capture，高度偏好eagle-semantic-preview-height，至少保留200px结果区；28px操作按钮与5px CSS箭头。4个相关单元测试文件、脚本语法/diff、独立Edge预览定向/布局定向/完整仓库smoke通过，覆盖真实视频复用/同源定位/暂停逐帧/音量静音速度，以及实际鼠标调高/画面缩放/键盘边界/缩窗/收起/按钮等高。已有本地截图保留。

### TASK-20261026-007 — 双预览方式与界面改动发布

- 状态：ready-for-human
- 目标：提供右侧素材详情与初版点击展开的顶部预览选择，并将本轮及前两轮插件界面改动提交、推送到既有GitHub master。
- 背景：用户要求把之前更改推到GitHub，同时保留两种预览方式以供切换。
- 验收条件：「显示 → 预览方式」可切换并保留偏好；顶部模式释放右栏、关闭后恢复列表空间，切回恢复侧栏宽度；共用播放器，不重建结果、勾选、进度及播放状态；源码和开发记录推送既有origin，不包含个人配置、运行数据或本地截图。
- 涉及文件：TASK-20261026-005/006的插件源码、文档和现有测试；本轮扩展index.html、css/style.css、js/plugin.js、tests/warehouse.smoke.js与文档。
- 依赖/阻塞：实际Eagle仍需重载验收；本轮未操作宿主、后端服务、真实素材或索引。
- 备注：发布前fetch确认master与origin一致，保留历史；新模式复用同一video节点，以CSS Grid/display:contents布局切换，侧栏宽度偏好独立保留。相关单元及浏览器检查覆盖布局切换、标签/主题/分数、原视频拖拽、筛选、导航和旧主题兼容；真实合成视频检查切换前后源地址、暂停状态与时间保持。发布范围限本插件，已有本地截图不纳入。

### TASK-20261026-006 — 详情栏调宽与顶部操作精简

- 状态：ready-for-human
- 目标：支持拖动详情栏接缝调宽，删除顶部标题/常驻服务文字栏，并调整设置、新搜索与撤销整理的位置。
- 背景：用户根据实际界面要求继续收紧布局，连接成功仅保留索引按钮左侧绿灯。
- 验收条件：接缝可左右拖动、保存宽度、缩窗限宽；进入时提示加载服务，成功隐藏文字，失败仍有提示；设置在搜索仓库附近，新搜索紧随其右；撤销整理仅在具体主题的另存为主题一栏显示。
- 涉及文件：index.html、css/style.css、js/plugin.js、js/warehouse.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载 Eagle 插件生效；未操作宿主桌面、真实素材、索引或后端服务。
- 备注：Pointer Events捕获接缝拖动，支持键盘方向/Home/End并阻止预览切换；宽度偏好使用localStorage，失败保留会话状态，缩窗不覆盖原偏好。状态灯保留tooltip/aria状态，加载和失败文字可见，在线仅绿灯。工具栏在仓库列表也保留，确保设置和新搜索可访问；Ctrl+Z沿用既有行为。2个相关单元测试文件、改动脚本语法与diff检查通过；独立Edge定向布局和完整仓库smoke通过，覆盖实际鼠标拖动、宽度偏好写入、窄窗限宽及放大恢复、键盘边界、服务加载/离线/在线与各页面按钮位置/显隐。保留前轮修改及已有截图，未提交或推送。

### TASK-20261026-005 — 紧凑操作菜单与右侧详情栏

- 状态：ready-for-human
- 目标：参考 Eagle 收纳选项与右侧布局，沿用插件现有浅色、蓝色强调色及卡片样式。
- 背景：用户要求减少页面操作占用，移除片段目录、当前帧转文字搜索、准备/拖出片段、画幅筛选及快速审片。
- 验收条件：搜索选项、筛选、显示、整理所选与主题管理集中在菜单；右侧统一显示预览、所属主题、全部标签、Eagle 星级及片段评分、基本信息；主题可跳转、标签可搜索，列表与详情独立滚动，保留原视频拖拽与历史主题兼容。
- 涉及文件：index.html、css/style.css、js/search.js、js/plugin.js、js/warehouse.js、js/topicRelations.js、js/frameSearch.js、js/mediaDrag.js、现有相关测试、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载 Eagle 插件查看实际素材效果；沿用停止宿主桌面控制的要求，未操作 Eagle、原素材、索引或后端服务。
- 备注：6 个相关单元测试文件、改动脚本语法和 diff 检查通过；独立 Edge 定向布局及完整仓库 smoke 通过。覆盖 480/800/1100/1450 像素布局、互斥菜单与 Esc、详情字段及全量标签、主题跳转、筛选零推理零写盘、原视频拖拽去重/跨库/失效保护；完整回归覆盖真实合成视频逐帧/封面/视觉搜索、历史文字主题重放、收录/改分/撤销/恢复/导航。Eagle 星级在详情中只读，改分仍经「整理所选」。移除生成文字和片段准备的前端执行路径，不删除已有片段文件、历史数据或后端兼容接口；快速审片模块停止加载。未提交或推送，保留工作区已有截图。

### TASK-20261026-004 — 同步插件及配套后端到 GitHub

- 状态：ready-for-human
- 目标：将当前源码与开发记录提交到插件 master、后端 main，并推送既有 origin，保留历史。
- 背景：用户要求将本轮完成的功能推到 GitHub；待同步同时包含此前未发布的主题筛选/归属比较、加载优化、智能选帧及后端可靠性改动。
- 验收条件：两个远程分支与对应本地提交一致；个人配置、运行数据、模型、索引、实验产物及本地截图不进入本次提交。
- 涉及文件：插件当前源码、测试、文档；后端当前源码、测试、工具、许可证及文档。
- 依赖/阻塞：原生 Eagle/PR/AE 拖放和服务重启的待验收项沿用 TASK-20261026-003，推送不代表宿主验收完成。
- 备注：发布前 fetch 确认插件与远程一致、后端领先5提交且无落后；对本次候选文件及5个未推送提交逐项扫描凭据模式，未发现命中。既有功能验证见前述任务记录；不执行真实素材推理或索引写入。

### TASK-20261026-003 — 原视频拖出与持久片段准备

- 状态：ready-for-human
- 目标：搜索/主题结果默认拖完整原视频，提供「准备片段 → 拖出」用于 PR / AE。
- 背景：用户确认默认拖原视频、独立准备片段，并要求先实现试用。
- 验收条件：原生文件拖拽、已选素材去重；原始帧切点及音频保留；长期目录、复用、校验完成才可拖出；预览切换、跨库、文件丢失保护。
- 涉及文件：js/mediaDrag.js（新增）、js/search.js、js/api.js、js/config.js、js/plugin.js、index.html、css/style.css、tests/api.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md；后端edit_clip.py（新增）、api_v1.py、tests/test_api_v1.py及AGENT.md。
- 依赖/阻塞：5006旧进程仍需从插件设置重启，Eagle需重载。自动审批以blocked by policy拒绝鉴权关闭及重启命令，未提供更具体原因，命令未执行。未操作Eagle/PR/AE桌面，原生跨应用拖放及工程重开引用待用户试用。
- 验证补充：最终独立Edge完整仓库smoke通过，覆盖既有搜索、预览、封面、主题整理、恢复、导航及跨库保护；新增API能力检查回归通过。
- 备注：原视频拖拽无需服务；片段为原尺寸H.264 CRF16/AAC320k，8-bit SDR 4:2:0以外明确拒绝并提示拖原视频，不降质替代。新文件只在用户所选库外目录准备，不自动清理。38项后端API测试、3个相关前端单元测试文件、语法与diff检查通过；独立Edge定向smoke覆盖单个/已选去重、取消目录、拒绝库内目录、准备失败、输出丢失、迟到响应、跨库及800/1100像素布局。真实合成视频检查普通25帧、首/尾单帧、无音频、范围越界、复用、10-bit拒绝、失败清理；修正VFR时基与末帧包时长后逐帧时间戳及音视频1.08秒一致，最终常帧率25帧逐帧灰度平均差最大约0.346（0～255尺度，仅合成样例）。修复预览状态直接挤占横排导致操作不可见的问题。原有工作区改动保留，未提交或推送、未写真实素材库或索引。

### TASK-20261026-002 — 打开主题时的首屏与归属加载阻塞

- 状态：ready-for-human
- 目标：修复用户点进仓库主题后片段列表加载慢的问题。
- 背景：用户明确慢在打开具体主题；只读核对当前库有24个主题、194033条已存片段，matches资源约160.6MB，最大主题45660条。打开主题不执行选帧推理。
- 验收条件：首屏不等待历史全部卡片重建；保留分组/加载数量及点击恢复滚动语义；归属扫描分段并合并同版本读取，版本变化与跨库保护不退化；仅更新已渲染卡片的归属。
- 涉及文件：js/search.js、js/topicRelations.js、tests/searchReliability.test.js、tests/archiveStore.test.js、AGENT.md、AGENTS.md。
- 依赖/阻塞：需重载Eagle插件并确认实际主题打开体验；未操作Eagle桌面，未改真实仓库数据、索引或后端服务。
- 备注：复现历史6000条时，旧路径在首次RAF前补建99批；新路径先让首屏绘制，再逐批恢复并检查导航代次，恢复期间不覆盖用户新滚动。真实数据独立Node只读测得全库资源读取/JSON解析约1116ms、原归属建表约701ms；新分段建表约1517ms并让事件循环运行99次，主要改善阻塞，不宣称总扫描更快。WeakMap归属刷新只遍历DOM；同签名在途Promise共享；被取代的旧读取标记取消，避免清空新缓存。3个相关单元测试文件、脚本语法及独立Edge归属/比较定向smoke通过，覆盖6000条恢复、共享读取、版本变化、过期读取与新缓存竞态。保留既有工作区修改，未创建提交或推送。

### TASK-20261026-001 — 复用现有向量的轻量内容选帧

- 状态：ready-for-human
- 目标：减少固定首/中/尾遗漏画面的问题，控制选帧额外耗时。
- 背景：用户同意复用FG-CLIP2特征的方案，随后指出固定3帧过少，调整为按内容覆盖动态选择，默认上限12帧、可调1～32。
- 验收条件：复用现有采样和向量，不新增解码/推理；实际数量按差异提前停止，返回真实帧；保留原三帧与DINO模式、镜头边界及旧索引；设置、参数和服务能力检查完整。
- 涉及文件：js/config.js、js/api.js、js/plugin.js、index.html、tests/api.test.js、tests/reliability.test.js、README.md、AGENT.md、AGENTS.md；后端video_utils.py、embedding_model.py、index_jobs.py、api_v1.py、现有相关测试及AGENT.md。
- 依赖/阻塞：Eagle需重载；实际配置读取确认为content_adaptive、上限12，自动索引关闭。既有索引不会自动更新，真实素材检索收益与大库容量成本尚未测评。
- 备注：先选接近均值的实际帧，再按最大未覆盖余弦距离贪心补帧，平局优先时间分散，距离≤0.02停止；不生成均值向量、不加载DINO。80项相关后端测试、3个前端测试文件、语法及diff检查通过；新增现有文件内针对性回归用于检查不重复推理、短暂变化、超过3帧/可调上限、静态停止、单帧和取消。生成10秒视频热模型交错两轮对照，原模式0.999/0.969秒，内容模式1.233/0.936秒，平均额外0.100秒（约10.2%，样例有波动，不外推真实库）；镜头边界一致，原模式各3帧，新模式1/1/2帧。未提交真实素材搜索或索引任务，未控制Eagle、创建提交或推送；5006按空闲检查及鉴权流程重启加载新代码，后端默认仍triplet以兼容其他消费者。

### TASK-20261025-001 — DINOv3 与 CSES 智能选帧

- 状态：ready-for-human
- 目标：参考 Locution-Pro，在建索引时优先保留有变化、有代表性的画面，提高短暂画面被索引的机会。
- 背景：用户明确提供 DINOv3 + CSES 参考，要求类似的查询无关智能选帧。
- 验收条件：保留原镜头检测及三帧模式；可切换DINOv3/CSES，按时长分配探测/补采/输出预算并提前停止；DINO仅选帧，检索仍用FG-CLIP2/CLIP；旧索引可读，取消及单帧边界正确，模型可复现准备。
- 涉及文件：js/config.js、js/api.js、js/indexer.js、js/plugin.js、index.html、tests/api.test.js、tests/reliability.test.js、README.md、AGENT.md、AGENTS.md；后端 video_processing/smart_frames.py、embedding_model.py、index_jobs.py、api_v1.py、tools/prepare_dinov3.py、requirements.txt、相关现有测试及许可证/工程说明。
- 依赖/阻塞：默认仍使用三帧模式；用户需重载Eagle后在设置的建索引参数选择智能选帧。既有索引不会自动更新，未触发真实素材重建或恢复此前取消的真实搜索测评。
- 备注：已安装CPU onnxruntime 1.24.4及flatbuffers，下载Locution-Pro固定revision的DINOv3 ViT-S+公开ONNX约115MB权重并验证全部SHA256，保留许可证。移植CSES的局部新颖性、0.7～1质量修正、时间/视觉覆盖贪心；每镜头探测4～64、总编码最多128、输出最多32，95%覆盖可提前停。不更改短镜头合并；旧服务能力不足在提交前明确拦截，不留下未知任务。77项相关后端测试、3个前端测试文件、改动脚本语法及diff检查通过；生成10秒视频20候选选6帧，包含首/中/尾漏掉的8.4～9.2秒变化，选帧约0.98秒、模型加载约0.31秒，仅为合成样例。另完成真实DINO/FG-CLIP2推理→临时Lance四向量→文本检索链路，临时素材及索引已清理。5006确认空闲后鉴权重启，health协议2、智能选帧能力及模型加载正常；启动执行既有预热，未发送真实素材搜索/索引任务。未操作Eagle、提交或推送。真实库收益未测评；选中帧号目前仅返回及记日志，更多帧对max分数、mean和去重的影响见AGENT.md。

### TASK-20261023-003 — 打开主题时提示返回上次滚动位置

- 状态：ready-for-human
- 目标：打开仓库中的对应主题时，短暂提示并允许点击返回该主题上次浏览位置。
- 背景：用户澄清入口应出现在具体主题打开时，目标为主题结果列表的滚动位置。
- 验收条件：打开主题先停留顶部；有非顶部历史时提示约 4 秒，点击后才恢复，超时淡出且不跳转；恢复分组/批次状态，入口绑定主题和库，导航或筛选排序变化后失效。
- 涉及文件：js/warehouse.js、js/search.js、index.html、tests/warehouse.smoke.js、tests/searchReliability.test.js、tests/warehouseNavigation.test.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载及宿主手工验收待用户完成，未操作真实素材库或后端服务。
- 备注：复用既有浮动提示，主题打开时将滚动恢复改为点击触发；仓库列表、返回独立搜索及同主题内部修改仍沿用原恢复流程。改动脚本语法检查、2 个相关单元测试文件及独立 Edge 完整仓库 smoke 通过；覆盖点击精确恢复、超时保持顶部、排序后入口失效、分组与加载数量保留及审片退出后的恢复。浏览记录仍仅在本次插件会话按库/主题保存。保留原有改动，未创建提交或推送。

### TASK-20261023-002 — 结果内组合筛选与跨主题归属比较

- 状态：ready-for-human
- 目标：本地按标签、视频名、画幅及片段时长上下限组合筛选；展示片段主题归属并比较两个主题的共有、独有片段。
- 背景：用户要求研发这两项整理功能，优先使用不需要重新推理的已有结果。
- 验收条件：普通搜索及主题都可组合筛选，保留完整结果、清除隐藏勾选并隔离会话条件；归属与比较按素材 ID/原始帧精确匹配、兼容旧路径，排除已移除片段；比较完整主题、支持预览与刷新，不调用搜索或写入主题。
- 涉及文件：js/search.js、js/warehouse.js、js/topicRelations.js（新增）、js/plugin.js、index.html、css/style.css、tests/searchReliability.test.js、tests/archiveStore.test.js、tests/warehouseNavigation.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载及宿主内手工验收待用户完成，未操作真实素材库或后端服务。
- 备注：7 个相关单元测试文件及改动脚本语法检查通过；独立 Edge 完整仓库 smoke 与新增功能定向 smoke 通过，检查 480/1100 像素截图。覆盖条件交集、上下限冲突、未知画幅、隐藏勾选、会话恢复、ID/旧路径及原始帧、归属跳转、共有/独有列表、主题修改后刷新、跨库拦截；隔离确认筛选/比较零搜索请求、零仓库写入。主题归属按版本缓存并异步读取，首次读取成本与当前库已存主题片段量有关，未做真实大库性能验收；预览界面及回退接线已检验，未宣称真实素材播放已验收。保留原有改动，未创建提交或推送。

### TASK-20261023-001 — 最近 1000 个素材的 Qwen3-VL 2B 独立试验

- 状态：ready-for-human
- 目标：真实试跑 Qwen3-VL-Embedding-2B 与 Qwen3-VL-Reranker-2B，评估动作及运镜查询的运行成本并提供可播放的排序对照。
- 背景：用户选择先小批量尝试，随后指定按最近添加的 1000 个素材运行；授权范围限于本次独立真实素材试验，不自动恢复历史全库质量测评。
- 验收条件：按 Eagle 加入时间取固定清单；两个指定 2B 模型真实推理；保留参数、权重版本、原始分数与耗时；不写原素材或覆盖正式索引；提供 Embedding 与 Reranker 结果对照，无人工真值时不计算准确率。
- 涉及文件：后端 tools/qwen3_video_trial.py、后端 AGENT.md、本文件；权重置于已忽略的 models/，实验产物置于已忽略的 temp/qwen3-vl-2b-20261021/。
- 依赖/阻塞：已跑通并生成 full-report.html；用户于 2026-10-23 反馈“感觉效果欠佳”，本轮配置未达到用户预期，暂不接入正式搜索或扩大试验。尚无逐项人工标签，未量化准确率或确定效果欠佳的原因。
- 备注：固定最近 1000 个素材快照，加入时间为 2026-10-17 22:32:49 至 2026-10-18 00:19:58；872 个 MP4、128 个 MP3，音频明确跳过，不补入更旧素材。已核对本机 Eagle SDK importedAt 对应 modificationTime，未使用磁盘修改时间或 lastModified。视频约 43 分钟，按最长 8 秒分为 898 个窗口，约 4 FPS、最多 32 帧、最长边 224px、BF16、SDPA、逐片段执行，模型分阶段加载。Embedding 全部完成约 450.46 秒、峰值分配 4199MiB；8 条查询各取前 20 个候选，160 对 Reranker 约 105.54 秒、峰值分配 4212MiB。中断后复用本轮已完成向量，只补重排。官方权重 SHA256 校验通过，固定源码及两个权重 revision 见 manifest 和下载记录；未安装或改动后端依赖。定位本机 Conv3D 慢路径后，试验脚本将无重叠投影等价改写为 FP32 累加矩阵乘法、返回 BF16，8 片段由约 134 秒降为 5.6 秒；与原实现向量余弦 0.99936～0.99971，存在浮点差异，未宣称完全一致。另修正官方重排脚本在 Transformers 5.7 下多模态标记未张量化的兼容问题。1000 个唯一 ID、898 个向量、8 组候选、160 对分数、排序和原文件引用校验通过，脚本编译及独立 Edge 截图检查通过；模型进程已退出并释放显存。抽帧查看眨眼前三名仅作定性参考，未形成准确率结论。未操作 Eagle 桌面、修改原库、启动正式服务或创建 Git 提交。

### TASK-20261021-002 — 移除专项动作核验并调研通用视频检索

- 状态：ready-for-human
- 目标：移除眨眼/运镜专项连续帧核验，查找可复用的通用动作与运镜处理方案。
- 背景：用户要求先去掉专项检验，再参考成熟项目覆盖转身、抬头及运镜等连续运动。
- 验收条件：前后端不再分流动作词、不强制修改阈值或重排、不显示动作核验信息；旧主题及索引保留；提供有官方来源的替代方案，未选定前不下载或接入模型。
- 涉及文件：js/api.js、js/search.js、js/plugin.js、js/warehouse.js、index.html、css/style.css、tests/api.test.js、tests/searchIndexCache.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md；后端 text_search_service.py、test_text_search_service_units.py、AGENT.md，移除独立 temporal_search.py 及专项测试。
- 依赖/阻塞：5006 当前未运行，下一次启动加载本轮后端代码；Eagle 需重载。独立浏览器 smoke 因默认 Node 环境缺少 Playwright 未执行，未安装依赖或操作宿主。
- 备注：4 个修改后 JS 模块及 smoke 脚本语法检查、6 个相关前端测试文件、后端 57 项相关测试和 Python 编译检查通过；最终接线修改后重跑 UI 与仓库导航测试通过。新增回归置于现有测试文件，确认动作词不发送专项参数、普通缓存可复用、旧 auto 请求仍使用原词和原阈值。源码不再引用专项核验，未改真实库、索引或启动服务，未做真实搜索测评。调研官方实现：QwenLM/Qwen3-VL-Embedding（视频召回及重排）、OpenGVLab/InternVideo 与 google-deepmind/videoprism（视频编码）、sy77777en/CameraBench（运镜微调模型及 VQAScore）、NVIDIA-AI-Blueprints/video-search-and-summarization（分块描述与检索）；方案尚未接入。保留其他已有改动，本轮未创建提交或推送。

### TASK-20261021-001 — GitHub 开源归档

- 状态：ready-for-human
- 目标：将当前插件源码、测试和开发记录同步到既有 GitHub 仓库并公开，保留原提交历史。
- 背景：用户要求上传项目开源记录，并明确选择 MIT 许可证。
- 验收条件：最新源码推送至 `zyc2pi/eagle-video-semantic-search` 默认分支；仓库公开且包含 MIT LICENSE、安装入口及已有开发记录；不提交个人配置、日志、仓库数据或本地打包产物。
- 涉及文件：当前未提交的插件源码、测试及开发记录，新增 LICENSE，完善 .gitignore、README.md、安装说明.md、AGENTS.md。
- 依赖/阻塞：本仓库只发布插件；后端、模型及索引按现有独立仓库和本地环境管理。
- 备注：19 个 JavaScript 文件语法检查、32 个现有测试文件通过；当前文件与 20 个历史提交的敏感凭据模式扫描未发现命中，历史无配置、日志或私钥文件路径。保留原提交历史，补充源码安装步骤和许可证说明；未操作 Eagle、真实素材、索引或后端服务，未执行真实搜索测评。本地独立截图不纳入发布。

### TASK-20260905-001 — 搜索仓库与素材加入时间筛选

- 状态：ready-for-human
- 目标：把结果存档升级为按库隔离的主题仓库，支持保存条件、手动更新、新增比较及导入时间筛选。
- 背景：用户通过搜索整理杂乱素材，持续加入新素材，需要重复使用主题并识别新命中的片段。
- 验收条件：独立卡片页及单层分类；保存筛选后的完整结果；按原条件手动更新并标记新增；支持近半年、近 1～5 年和自定义日期；旧存档保留兼容；失败不覆盖旧结果。
- 涉及文件：js/archiveStore.js、js/searchRecipe.js、js/warehouse.js、js/search.js、js/api.js、js/plugin.js、index.html、css/style.css、tests/、README.md、AGENT.md、.gitignore。
- 依赖/阻塞：实际 Eagle 重载与真实素材库手工冒烟尚待完成；用户按 Esc 停止了桌面控制，未继续操作 Eagle。
- 备注：实现及自动验证完成；JavaScript 语法检查、7 个测试文件及独立 Edge 浏览器 smoke 通过。覆盖日期边界、旧存档迁移、跨库隔离、未渲染结果保存、重命名不重搜、更新新增、搜索/写盘失败、零结果、三类查询来源和窄窗布局。保留原有未提交改动，未创建 Git 提交。

### TASK-20260905-002 — 仓库卡片布局、独立时间筛选与自选帧封面

- 状态：ready-for-human
- 目标：修复多排卡片裁切，将时间筛选移入工具栏，允许主题卡片直接选择时间及使用素材当前帧作封面。
- 背景：用户截图显示九张主题卡片被压扁，文字和按钮不可见；用户还需要在每张卡片内选时间，并从素材预览中固定封面。
- 验收条件：多排卡片文字与按钮完整且可滚动；“加入 Eagle”紧随视觉搜索按钮；卡片和主题页支持独立预设/自定义日期即时本地筛选，筛选不重新搜索或写盘；逐帧选择并保存封面，重开及搜索更新后保留，支持恢复默认。
- 涉及文件：index.html、css/style.css、js/search.js、js/warehouse.js、js/archiveStore.js、js/coverFrame.js、tests/、README.md、AGENT.md。
- 依赖/阻塞：遵循用户停止桌面控制的偏好，未操作 Eagle；真实库内重载和手工冒烟待用户验证。
- 备注：复现并确认 grid 自动行收缩导致卡片从约 318px 压为 140px，改为内容行高。用户澄清后将卡片时间操作纠正为即时本地筛选，与更新结果分开。浏览器回归覆盖离线筛选零请求零写盘、清除筛选恢复完整快照、非法日期、原条件更新、JPEG 封面持久化、写失败保护、更新保留及恢复默认。JavaScript 语法检查、8 个测试文件和独立 Edge smoke 通过；未创建 Git 提交。

### TASK-20260905-003 — 精简卡片与搜索操作

- 状态：ready-for-human
- 目标：移除仓库卡片时间控件、所有时间选择器前的“加入 Eagle”文字，以及搜索中的导出片段、打标签、镜头标签和全部结果在 Eagle 中选中操作。
- 背景：用户希望卡片更简洁，时间筛选保留在打开后的主题内。
- 验收条件：卡片无时间选择器；主题内仍可即时本地筛选；四项操作及对应事件处理移除，导出片段设置同步清理；搜索、预览、封面操作正常。
- 涉及文件：index.html、js/warehouse.js、js/search.js、js/plugin.js、tests/warehouse.smoke.js、README.md、AGENT.md。
- 依赖/阻塞：未控制 Eagle 桌面；真实库重载与手工检查待用户验证。
- 备注：独立 Edge smoke 通过，覆盖控件移除、主题本地筛选、搜索、封面及多排布局；未创建 Git 提交。

### TASK-20260905-004 — 精简预览操作并保持单行

- 状态：ready-for-human
- 目标：移除提纯此视频、生成提示词搜索，预览按钮及文字保持单行。
- 背景：用户截图中的预览按钮文字和封面操作折行。
- 验收条件：移除两项操作及事件处理；定位、逐帧、封面、收起按钮单行排列；窄窗口可横向滚动。
- 涉及文件：index.html、css/style.css、js/plugin.js、tests/warehouse.smoke.js、README.md、AGENT.md。
- 依赖/阻塞：真实 Eagle 重载待用户验证，未操作桌面。
- 备注：独立 Edge 验证 1100/800 像素窗口下按钮同排、文字不折行，逐帧和封面回归通过。未创建 Git 提交。

### TASK-20260927-001 — 勾选素材添加标签与新文件夹

- 状态：ready-for-human
- 目标：对搜索结果勾选的原素材追加标签或加入 Eagle 新文件夹，默认搜索名称并允许修改。
- 背景：用户希望直接把检索命中的素材整理到 Eagle 标签或新文件夹中。
- 验收条件：未选择时禁用操作；按素材 ID 合并多个片段；名称默认当前主题名或已执行查询名且可编辑；保留原标签与文件夹；取消不写入；部分失败和失效素材明确计数；新文件夹创建于当前库根目录。
- 涉及文件：index.html、css/style.css、js/plugin.js、js/eagleBridge.js、js/warehouse.js、tests/eagleBridge.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：遵循此前停止桌面控制的偏好，未操作真实 Eagle 素材库；插件重载后的真实写入验收待用户完成。
- 备注：JavaScript 语法检查、8 个测试文件和独立 Edge smoke 通过。覆盖素材去重、原归属保留、重复标签、空名称、跨库拦截、失效素材、部分保存失败与创建文件夹失败；浏览器覆盖默认名称、改名、取消及主题名称。保留原有未提交改动，未创建 Git 提交。

### TASK-20260927-002 — 精简主题栏与移除只看新增筛选

- 状态：ready-for-human
- 目标：删除主题栏分类名、新增计数及封面说明，移除只看本次新增功能，压缩栏高。
- 背景：用户截图显示说明文字把主题栏撑高，要求精简排版。
- 验收条件：主题栏无未分类、本次新增计数、封面提示及只看新增控件；保留素材/片段数、更新时间、时间筛选和封面操作。
- 涉及文件：index.html、css/style.css、js/warehouse.js、js/search.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载待用户验证，未操作桌面。
- 备注：移除控件及筛选状态、事件与空结果文案，减少主题栏上下留白。JavaScript 语法检查、8 个测试文件和独立 Edge smoke 通过，验证控件删除及 1100 像素窗口主题栏高度小于 90px，封面与搜索回归通过。未创建 Git 提交。

### TASK-20260927-003 — 取消全部选择

- 状态：ready-for-human
- 目标：在已选数量旁提供一键取消全部选择。
- 背景：用户需要批量清除搜索结果勾选。
- 验收条件：清空全部选择状态及卡片勾选高亮，同步更新数量和批量操作按钮；没有选择时禁用按钮。
- 涉及文件：index.html、js/search.js、js/plugin.js、tests/warehouse.smoke.js、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载待用户验证，未操作桌面。
- 备注：直接清空选择集合并更新已渲染卡片，不重新渲染或触发搜索。JavaScript 语法检查、8 个测试文件及独立 Edge smoke 通过，覆盖清空后按钮禁用和重新勾选。未创建 Git 提交。

### TASK-20260927-004 — 移除以选中素材搜相似入口

- 状态：ready-for-human
- 目标：移除工具栏以 Eagle 选中素材搜相似功能。
- 背景：用户了解实现及限制后要求去掉此入口。
- 验收条件：按钮、事件处理、按钮状态接线和使用提示移除；时间筛选紧随搜索仓库；结果卡片找相似、剪贴板搜索及历史视觉主题重放正常。
- 涉及文件：index.html、js/plugin.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载待用户验证，未操作桌面。
- 备注：JavaScript 语法检查、8 个测试文件及独立 Edge smoke 通过；浏览器改用卡片找相似验证视觉主题保存和重放。未创建 Git 提交。

### TASK-20260927-005 — 软件整体检查与更新建议

- 状态：ready-for-human
- 目标：检查当前软件的稳定性、数据保护、交互和性能更新空间，形成有证据的优先级建议。
- 背景：用户要求整体检查整个软件可以更新的地方，本轮为评估，不实施业务改动。
- 验收条件：核对当前代码和后端关键契约，区分已确认问题与待实测风险，记录验证结果及建议顺序。
- 涉及文件：REVIEW-20260927.md、AGENTS.md；只读检查插件主要模块及后端索引、搜索相关实现。
- 依赖/阻塞：真实 Eagle 操作、模型质量评估和大库性能基准未执行；后续实施范围待用户选择。
- 备注：JavaScript 语法、8 个测试文件及独立 Edge smoke 通过；隔离复现同名库索引冲突、索引断线不收尾、配置写失败不报告。完整证据及更新建议见 REVIEW-20260927.md。保留已有改动，未修改业务代码、真实库或服务，未创建 Git 提交。

### TASK-20260927-006 — 整体更新完整解决方案

- 状态：ready-for-human
- 目标：将整体检查发现转化为覆盖全部问题的分阶段实施方案。
- 背景：用户要求生成全部完整解决方案；本轮输出设计，不实施业务改动。
- 验收条件：覆盖库身份、任务协议、配置、导入导出、交互、恢复、性能与文档，明确迁移回滚、依赖及验收。
- 涉及文件：SOLUTION-20260927.md、AGENTS.md。
- 依赖/阻塞：方案待进入实施；Eagle 稳定库 ID、真实库性能与模型质量需在实施阶段核实。
- 备注：方案覆盖检查报告全部条目，核对后端任务队列及提纯插件索引命名；仅新增方案与任务记录，未修改业务代码、真实数据或服务，未创建 Git 提交。文档覆盖与格式检查完成；本轮不重复业务测试。

### TASK-20260929-002 — 仓库 UI 优化与视图切换

- 状态：ready-for-human
- 目标：精简主题时间筛选提示、压缩仓库页面空隙、优化跳转逻辑、添加右键批量分类、支持卡片/条栏视图切换。
- 背景：用户截图显示"筛选已存结果"文字占用空间且箭头处空隙较大；需要更紧密的 UI、更好的分类批量操作体验和灵活的视图方式。
- 验收条件：移除"筛选已存结果"提示文字；减少仓库页面各部分间距；检查并优化所有跳转逻辑；支持右键或 Shift/Ctrl 多选卡片后批量修改分类；支持卡片与条栏视图切换，切换状态保留，条栏视图展示关键信息且可单击打开。
- 涉及文件：index.html、css/style.css、js/warehouse.js、js/archiveStore.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载待用户验证，未操作桌面。
- 备注：已删除"筛选已存结果"文字；压缩页面空隙（padding、margin、gap 全面减小）；支持卡片/条栏视图切换；支持 Ctrl/Shift 多选和右键批量修改分类；在 ArchiveStore 添加 setCategory 方法。JavaScript 语法检查和 15 个测试文件全部通过。保留原有未提交改动，未创建 Git 提交。

### TASK-20260929-003 — 旧索引兼容迁移引导

- 状态：ready-for-human
- 目标：检测旧库名称索引，提示用户使用后端离线迁移工具迁移到新 UUID 身份，复用已有向量。
- 背景：TASK-20260929-001 将索引识别从"库名称"改为"UUID"以防止同名库串数据；用户报告索引全部消失需要重新索引，实际旧索引仍在后端（mad相关 78,169 条、叠加素材 210 条），但插件无法识别。后端已提供离线迁移工具 `tools/index_package.py migrate`。
- 验收条件：插件启动时检测当前库是否存在旧名称索引；存在时在索引状态提示中显示明确引导："检测到旧索引 XX 条记录，点击查看迁移步骤"；点击显示详细迁移操作步骤（关闭服务、运行迁移命令、重启验证）；迁移后旧索引可被新 UUID 身份识别使用；不自动执行迁移，避免误操作覆盖数据。
- 涉及文件：js/indexer.js、js/plugin.js、css/style.css、AGENTS.md。
- 依赖/阻塞：后端 `tools/index_package.py migrate` 命令已实现（UPDATE-20260929.md 确认）；真实迁移需用户在后端目录执行离线工具；插件侧通过 `Api.listIndexes()` 查询全部索引并与当前库名称比对检测旧索引；真实 Eagle 重载和迁移操作待用户验证。
- 备注：在 indexer.js 添加 `detectLegacyIndex()`、`getLegacyIndexInfo()`、`clearLegacyIndexCache()` 方法；在 plugin.js 的 `refreshIndexHint()` 中检测旧索引并显示明确引导链接；添加 `showLegacyIndexMigrationDialog()` 显示详细迁移步骤、注意事项和一键复制命令功能；添加迁移对话框样式。JavaScript 语法检查和 15 个测试文件全部通过。保留原有未提交改动，未创建 Git 提交。

### TASK-20260929-001 — 整体可靠性、库隔离与仓库恢复更新

- 状态：ready-for-human
- 目标：实施 SOLUTION-20260927.md 中已确认的可靠性、交互、恢复和容量改动。
- 背景：用户要求完成全部方案；在原有未提交改动上继续实施，搜索/提纯/后端分别保持仓库边界。
- 验收条件：配置失败不假成功；任务身份/同名库隔离；索引维护有校验备份回滚；搜索取消与预览重试；批量失败重试；展示编辑离线；仓库备份/资源拆分/恢复及回归验证。
- 涉及文件：js/、index.html、css/style.css、tests/、tools/、README.md、ROADMAP.md、AGENT.md、SOLUTION-20260927.md、UPDATE-20260929.md、EVALUATION.md；后端身份/任务/维护模块及测试，提纯 js/plugin.js 和 AGENT.md。
- 依赖/阻塞：用户反馈已基本完成真实环境测试且未发现问题，但未逐项记录覆盖范围；模型质量需人工标注，真实大库性能未验收。旧索引迁移已由 TASK-20260929-004 完成；5006 持续运行情况未单独确认。
- 备注：15个前端测试文件、全部JS语法、独立Edge smoke通过；后端122测试、提纯语法通过。用户于2026-09-29反馈基本测试完成、暂无问题。5006曾启动新版并只读核对协议2及idle状态，但不代表持续运行验证通过；未提交真实索引任务。索引导入导出改为独占锁保护的离线工具，在线覆盖禁用；仓库首次迁移仍可能同步停顿、孤立资源保守保留。实现与限制详见UPDATE-20260929.md。保留原有改动，未创建Git提交。

### TASK-20260929-004 — 旧索引静默迁移与数据去重

- 状态：ready-for-human
- 目标：代替用户执行旧索引迁移；去除索引中的重复数据；移除旧索引UI提示改为静默检测；清理旧索引目录避免重复检测。
- 背景：TASK-20260929-003 提供了迁移引导但用户报告"根本没有迁移的指令"；用户要求直接帮其完成迁移；迁移后发现索引包含重复数据（合并时新旧索引有33条重叠）；旧索引检测提示每次加载都弹出，用户希望改为静默模式，只在与agent对话时加载数据。
- 验收条件：使用Lance Python API完成旧索引到新UUID索引的数据合并；检测并去除重复记录；移除插件UI中的旧索引检测提示和点击事件，改为控制台静默记录；暴露window.showLegacyMigration()全局方法供开发者手动调用；清理或重命名旧索引目录使其不再被检测；所有操作不丢失数据，原索引备份保留。
- 涉及文件：js/plugin.js（移除旧索引UI提示，改为静默检测）、AGENTS.md；后端索引目录（合并、去重、重命名旧索引）。
- 依赖/阻塞：离线索引操作已完成；用户反馈基本完成真实环境测试且未发现问题，具体检索用例覆盖范围未逐项记录。
- 备注：执行完整迁移流程：后端服务已离线→使用lance.write_dataset(mode='append')合并旧索引78,169条和新索引33条→检测到33条重复记录→逐批读取并使用集合去重→重建索引为78,169条唯一记录→将旧索引重命名为.old后缀避免继续检测→修改plugin.js移除UI提示改为控制台静默记录并暴露window.showLegacyMigration()。JavaScript语法检查和15个测试文件全部通过。插件控制台显示"未检测到旧索引"验证成功。用户于2026-09-29反馈基本测试完成、暂无问题。保留原有改动，未创建Git提交。

### TASK-20260930-001 — 当前项目复查与改进建议

- 状态：ready-for-human
- 目标：复查最近更新后的当前实现，提出有代码证据与优先级的改进建议。
- 背景：用户要求查看当前项目并给出改进建议，避免重复已完成的整体更新。
- 验收条件：核对当前代码及后端相关契约；区分已复现问题与待实测风险；记录验证、建议顺序和评估边界。
- 涉及文件：REVIEW-20260930.md、AGENTS.md；只读检查插件及后端搜索、嵌入相关实现。
- 依赖/阻塞：具体实施范围待用户选择；真实模型质量和大库性能尚无本轮实测。
- 备注：全部 JavaScript 语法、15 个测试文件及独立 Edge smoke 通过。隔离复现 Shift 选择隐藏主题、批量分类全失败后丢失选择、分类旧快照覆盖、回收站清单膨胀及开启文本去重后 OP/ED 名称规则过滤其他命中。建议与证据见 REVIEW-20260930.md。仅新增评估与任务记录，未修改业务代码、真实素材、索引或服务，保留已有改动，未创建 Git 提交。

### TASK-20260930-002 — 完成当前检查报告中的修复与性能改进

- 状态：ready-for-human
- 目标：处理 REVIEW-20260930.md 的正确性、仓库交互、存储容量和检索性能问题。
- 背景：用户要求全部处理，随后明确取消真实搜索测评；保留当前工作区改动并分别遵守插件与后端边界。
- 验收条件：OP/ED 不误删相关命中；Shift 按可见排序范围选择；分类版本防覆盖；批量分类一次提交及失败重试；回收站资源保持拆分；仓库分批渲染、偏好及菜单完整；后台包操作不阻塞主线程；后端有界缓存/分块打分/去重与合批查询通过隔离回归；不执行真实搜索测评。
- 涉及文件：js/archiveStore.js、js/archiveWorker.js、js/warehouse.js、css/style.css、manifest.json、tests/、tools/evaluate-search.js、README.md、AGENT.md、ROADMAP.md、EVALUATION.md、UPDATE-20260929.md、UPDATE-20260930.md、AGENTS.md；后端嵌入/搜索实现、相关测试及工程说明。
- 依赖/阻塞：最终5006关闭/重启被自动审批拒绝（blocked by policy，未提供具体原因），需用户在设置点击重启服务；真实 Eagle 重载与宿主手工验收留待用户操作。真实搜索测评按用户要求取消。
- 备注：全部报告问题的实现完成（真实测评除外）；18 个前端测试文件、语法及扩充 Edge smoke 通过，截图检查完整；后端全量140项通过。合成500主题分类20项约11582ms→477ms；合成CPU去重600场景约964ms→82ms，4查询合批约34ms→10ms，内存为数组估计，详见UPDATE-20260930.md。5006已启动且health协议2、模型加载与idle核验通过，但最后嵌入模块修改晚于进程启动，不能视为全部最终后端代码已生效；未发送真实搜索/索引请求。保留已有改动，未创建 Git 提交。

### TASK-20261001-001 — 前端性能与用户体验优化

- 状态：ready-for-human
- 目标：实施最高优先级的前端优化：快捷键系统、图片懒加载、搜索结果缓存。
- 背景：用户要求制定详细的前端优化任务规划并实施最先优先的项目；从 10 个优化方向中选择立即见效且影响最大的 3 项优先实施。
- 验收条件：全局快捷键系统（Ctrl+K 聚焦搜索、Ctrl+I 索引、Ctrl+W 仓库、Ctrl+/ 帮助）；快捷键帮助对话框；搜索结果卡片图片懒加载（IntersectionObserver，提前 50px 加载）；加载占位符动画（shimmer 效果）；搜索结果缓存（LRU 策略，最多 50 个查询，索引更新后自动清除）；所有功能向下兼容（LazyLoad 和 SearchCache 不存在时降级为原逻辑）；JavaScript 语法检查和所有测试通过。
- 涉及文件：js/shortcuts.js（新增）、js/searchCache.js（新增）、js/plugin.js、js/search.js、index.html、css/style.css、tests/searchCache.test.js（新增）、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载和用户体验验证待用户完成。
- 备注：实施了 3 个最高优先级优化：1) 快捷键系统 - 注册了 6 个全局快捷键，支持显示帮助对话框，忽略输入框中的快捷键（Escape 和 Enter 除外）。2) 图片懒加载 - 使用 IntersectionObserver 实现，提前 50px 开始加载，添加 shimmer 加载动画，ThumbLoader 自动使用懒加载或降级为直接加载。3) 搜索结果缓存 - LRU 策略最多缓存 50 个查询，基于查询参数自动生成缓存键，索引完成后自动清除缓存，控制台输出缓存命中/存储日志。所有改动向下兼容。JavaScript 语法检查和 19 个测试文件（含新增的 searchCache.test.js）全部通过。保留已有改动，未创建 Git 提交。

### TASK-20261001-002 — 搜索等待超时与跨视频去重性能修复

- 状态：ready-for-human
- 目标：修复正常索引但搜索一直等待、最终超时的问题，保留跨视频去重语义。
- 背景：用户搜索 `two people walk past each other without looking back`，阈值 11、去重开启，UI 一直停在等待服务返回结果；用户排查期间主动重启服务。
- 验收条件：原查询、原索引与去重设置下返回完整结果；同视频片段、严格阈值、排名贪心和超大场景切片不回退；不修改索引或降低结果阈值。
- 涉及文件：后端 A_coreUtils/search/text_search_service.py、tests/test_search_reliability.py、AGENT.md；插件 AGENTS.md。
- 依赖/阻塞：已通过真实索引 API 验证并重启 5006 新版服务；Eagle 窗口取消旧等待后重新搜索显示待用户确认，未操作桌面。
- 备注：关闭去重原查询约 3.07 秒返回 4718 片段，开启旧去重超过 30 秒未返回；1500 个不同场景、768 维回归复现候选数组重复拼装 9528 次。改为最多 32 场景/64 帧源批与有界目标批共享计算，按排名顺序应用贪心决定，保留严格阈值精度与超大场景切片。新版冷搜索约 10.19 秒返回 4297 片段（去除 421，去重约 7.72 秒）；后端 143 测试、Python 编译检查、前端 19 测试文件及全部 JS 语法通过。未重新索引、改配置或执行质量测评，保留已有改动，未创建 Git 提交。

### TASK-20261001-003 — 仓库主题返回原搜索会话

- 状态：ready-for-human
- 目标：浏览仓库主题后点击「新搜索」，恢复进入主题前的搜索关键词和结果。
- 背景：用户搜索烟花后打开仓库主题，再点新搜索仍显示仓库关键词及片段，原搜索状态被覆盖。
- 验收条件：原词、完整结果、查询条件、排序、时长筛选与勾选恢复；连续切换主题不覆盖返回目标；返回不请求服务；新的成功搜索替换旧会话；空搜索与跨库恢复安全。
- 涉及文件：js/search.js、js/warehouse.js、js/plugin.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载及宿主手工验收待用户完成；未操作桌面。
- 备注：独立 Edge 复现「烟花→主题 A→主题 B→新搜索」保留主题 B 关键词的问题。增加搜索内存快照与恢复，首次打开主题时保存，恢复后及新搜索完成后释放；恢复同步控件及选择，跨库丢弃快照。修正 smoke 未加载现有快捷键模块的问题，并修复因此暴露的 Esc 直接 close 绕过业务 cancel 保护。全部 JS 语法、19 个测试文件及扩充 Edge smoke 通过；覆盖连续主题、主题本地时间筛选、原结果/条件/视图/选择、零额外搜索、新搜索会话、空页、跨库与忙碌拦截。保留已有改动，未创建 Git 提交。

### TASK-20261001-004 — 当前帧视觉与文字搜索

- 状态：ready-for-human
- 目标：将卡片找相似改为预览选帧，支持固定当前帧视觉检索及画面转文字后的独立文本检索。
- 背景：用户多数时候按镜头中的某一帧找相似，选择方案 A，并要求同时支持该帧转文字搜索和开始试用。
- 验收条件：卡片打开预览而不立即搜索；普通结果支持逐帧；两种模式固定 JPEG 并正确换算转码源帧；视觉用 max 并排除包含源帧的自身镜头；描述可选择、编辑、重试和取消，迟到响应不覆盖新画面；截图与文本主题可重放；缓存完整区分帧、图片、参数和范围。
- 涉及文件：index.html、css/style.css、js/frameSearch.js、js/search.js、js/plugin.js、js/api.js、js/searchCache.js、js/searchRecipe.js、tests/frameSearch.test.js、tests/searchCache.test.js、tests/api.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md；后端 describe_service.py、visual_search_service.py、api_v1.py、tests/test_frame_query.py 和 AGENT.md。
- 依赖/阻塞：5006 health可用，但无效图片请求仍返回旧接口“需要提供 video_path”，确认运行进程尚未加载本轮图片描述能力。自动审批拒绝启动新版5006服务（blocked by policy，未给具体原因），需用户在插件设置中重启服务；真实 Eagle 重载与真实素材检索效果待用户验证。
- 备注：前端全部语法及20个测试文件、扩充独立Edge smoke通过；后端全量153项及最后提示词调整后的46项相关测试通过。真实测试视频覆盖多帧截图、两种查询、编辑文字、主题重放、失败重试和取消；本地MiniCPM合成图片实测仅1帧、200成功、约11.75秒，短语为“红色圆形物体”“蓝色正方形形状”“白底上的几何图形”，模型退出前已释放。该试验不代表真实检索质量。未访问真实素材或索引、未控制Eagle桌面，保留已有改动，未创建Git提交。

### TASK-20261003-001 — 预览逐帧按钮分行与精简就绪提示

- 状态：ready-for-human
- 目标：将上一帧、下一帧移到预览操作栏上一行，删除原生预览成功提示。
- 背景：用户截图显示底部操作拥挤并横向滚动，要求逐帧独立成行且去掉“原生预览已就绪”。
- 验收条件：逐帧按钮同排且位于其他操作上方；原生预览成功不显示提示、不占宽度；逐帧及当前帧搜索、封面功能正常。
- 涉及文件：index.html、css/style.css、js/search.js、tests/warehouse.smoke.js、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载待用户验证，未操作桌面。
- 备注：16 个 JavaScript 文件语法检查、20 个测试文件及独立 Edge smoke 通过；检查 1100/800 像素截图，逐帧独立成行、其他按钮保持单行，原生就绪状态隐藏；当前帧视觉/文本检索及封面回归通过。保留已有改动，未创建 Git 提交。

### TASK-20261003-002 — 仓库主题人工移除片段、持续排除与恢复

- 状态：ready-for-human
- 目标：支持从主题中人工移除选中片段，更新时持续排除，提供撤销和已移除列表即时恢复。
- 背景：用户希望人工清理与主题不符的检索结果；经逐项问答确定片段粒度、主题内持续排除、已移除列表、勾选与右键双入口、立即生效可撤销及立即恢复。
- 验收条件：仅影响当前主题选中片段；同视频其他片段保留；右键选中卡片操作全部勾选、未选中卡片仅操作自身；更新后不返回且不计入新增；移除/恢复不搜索、不写 Eagle 原素材；空主题仍能恢复；失败保留数据和选择；旧主题与跨库操作安全。
- 涉及文件：js/archiveStore.js、js/search.js、js/warehouse.js、index.html、css/style.css、tests/archiveStoreRemoval.test.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载与宿主手工验收待用户完成，未操作桌面；无需后端修改或重启。
- 备注：16 个 JS 文件语法检查、21 个测试文件及扩充独立 Edge smoke 通过；覆盖批量/右键移除、撤销、重开持久化、更新排除与新增计数、即时恢复及当前筛选、移除/恢复写失败重试、空主题、旧路径连续移除、同 ID 导入主题跨库拦截及独立搜索会话恢复。移除资源拆分、700 条记录、备份/回收站/包/损坏保护通过专项测试；73 条已移除列表分批渲染及 1100/480 像素窗口截图检查通过。人工操作保持搜索更新时间并递增 revision，保留已有改动，未创建 Git 提交。

### TASK-20261003-003 — 人工收录片段与参考评分

- 状态：ready-for-human
- 目标：从搜索或其他主题向一个已有主题添加选中片段，支持参考评分、逐片段及批量人工打分。
- 背景：经逐项问答确定片段粒度、单个已有目标、重复片段重新评分、重新加入解除排除；人工片段及分数在更新后保留。用户要求自主评分、目标分数参考、固定同最高分的置顶分及键盘调整，提交后留在来源页面。
- 验收条件：展示高/中/低分参考；批量填分后可逐个调整；上下 0.1、Ctrl 上下 1、左右切片段保留值；置顶同最高分、同分优先且之后固定；重复去重、解除排除和更新保留；取消/失败不改来源和目标；版本冲突需显式刷新参考；跨库旧会话拦截；完整资源恢复及窄窗可用。
- 涉及文件：js/manualAdd.js、js/archiveStore.js、js/search.js、js/warehouse.js、index.html、css/style.css、tests/sceneScores.test.js、tests/archiveStoreManual.test.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载与宿主手工验收待用户完成，未操作桌面；无需后端修改或重启。
- 备注：17 个 JS 文件语法检查、23 个测试文件及扩充独立 Edge smoke 通过。覆盖参考抽样、键盘小数、批量后单片段调整、精确固定置顶与同分排序、重复评分、重新加入、刷新保留不再命中人工片段、取消/写失败重试、并发版本冲突与显式刷新、空目标零分、跨主题来源保护、跨库拦截及搜索返回会话。存储专项覆盖身份移动/旧路径别名、错误格式与坏资源、备份/回收站/导入导出；1100/480 像素窗口截图检查通过。人工操作保持搜索更新时间，仅递增 revision；保留已有改动，未创建 Git 提交。

### TASK-20261003-004 — 搜索仓库功能优化建议

- 状态：ready-for-human
- 目标：评估当前仓库整理流程，提出有代码依据的功能优化顺序。
- 背景：用户要求思考当前仓库功能还可以优化哪些地方，结合已完成的人工收录、评分及持续移除能力提出建议。
- 验收条件：区分已有能力与新增建议；覆盖查找、评分、浏览位置、主题组织、更新与恢复；说明验证范围和实施顺序。
- 涉及文件：WAREHOUSE-REVIEW-20261003.md、AGENTS.md；只读检查仓库、搜索、人工评分及存储实现。
- 依赖/阻塞：用户已选择主题内查找、就地改分及返回位置恢复，由 TASK-20261003-005 实施；其他建议尚未实施，真实宿主操作频率及大库性能未实测。
- 备注：建议先做主题内查找、就地改分与返回位置，再补批量评分总览和只填未评分。6 个相关测试文件通过，证据及后续建议见 WAREHOUSE-REVIEW-20261003.md。未修改业务代码、真实素材或服务，保留已有改动，未创建 Git 提交。

### TASK-20261003-005 — 主题查找、就地改分与浏览位置恢复

- 状态：ready-for-human
- 目标：实施主题内查找、当前主题直接调整评分和浏览位置恢复，恢复提示独立浮动显示约 2 秒后淡出。
- 背景：用户选择仓库优化建议中的三项，并确认恢复提示显示约 2 秒。
- 验收条件：名称及人工评分筛选即时离线且按主题保留；就地评分预填完整人工值、固定当前目标、失败/冲突不覆盖；分页、分组折叠及滚动位置按库/主题恢复；浮动提示淡出并支持回到顶部；原搜索与跨库操作安全。
- 涉及文件：index.html、css/style.css、js/search.js、js/warehouse.js、js/manualAdd.js、tests/searchReliability.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md、WAREHOUSE-REVIEW-20261003.md。
- 依赖/阻塞：真实 Eagle 重载与宿主手工验收待用户完成，未操作桌面；无需后端修改或重启。
- 备注：17 个 JS 文件语法、23 个测试文件及扩充独立 Edge smoke 全部通过，1100/480 像素截图已检查。覆盖零搜索零写盘查找、隐藏勾选清除、主题条件隔离、完整人工分数预填、取消/写失败重试、显式刷新、已移除片段不得改分重新加入、跨库拦截、75 主题分页及 179 片段位置恢复、分组折叠/加载数量、2 秒淡出和回到顶部。补充迟到位置恢复的同库检查，并在结果隐藏前捕获原搜索位置。位置及查找偏好仅保留于会话内，保留原有未提交改动，未创建 Git 提交。

### TASK-20261007-001 — 当前插件安全、可靠性与开发方向复查

- 状态：ready-for-human
- 目标：继续检查当前实现的新漏洞及优化空间，提供可复现证据和实施顺序。
- 背景：用户要求继续检查插件，避免重复已经完成的仓库与检索改进。
- 验收条件：明确触发条件与影响，区分隔离复现、代码证据及未实测风险；记录针对性验证及开发方向。
- 涉及文件：REVIEW-20261007.md、AGENTS.md；只读检查插件与共享后端相关接口。
- 依赖/阻塞：具体修复范围待下一轮确定；真实 Eagle 宿主、浏览器到本地服务的攻击可达性与大库性能未实测。
- 备注：确认 9 项插件问题，包括外部仓库包脚本注入、懒加载限流/失败回退、缓存变化感知、覆盖清单错误处理、恢复版本回退、迟到主题载入及诊断契约；另隔离验证共享后端关闭函数无授权检查。17 个 JS 语法检查及 8 个针对性测试文件通过，独立 Edge 无害脚本标记验证通过。只新增评估与任务记录，未改业务代码、真实素材、索引或运行服务，保留已有改动，未创建 Git 提交。

### TASK-20261007-002 — 复查问题修复与功能推荐

- 状态：ready-for-human
- 目标：修复 REVIEW-20261007 的全部已确认问题，并推荐下一轮功能。
- 背景：用户要求解决检查发现的 bug，再给功能推荐；在已有未提交改动上继续。
- 验收条件：包渲染安全、图片六并发与失败回退、缓存版本/终态失效、覆盖未知状态、恢复防旧提交、导航迟到保护、正文超时/取消及任务明细正确；共享后端控制授权及分发不泄露凭据；完成相关验证与新版服务启动。
- 涉及文件：js/search.js、js/shortcuts.js、js/manualAdd.js、js/searchCache.js、js/indexer.js、js/plugin.js、js/api.js、js/service.js、js/archiveStore.js、js/warehouse.js、tests/、tools/pack-backend.ps1、tools/backend-config.template.json、AGENT.md、README.md、REVIEW-20261007.md、UPDATE-20261007.md、AGENTS.md；后端 local_control、index_revision、api_v1、text_search 及相关测试/契约文档。
- 依赖/阻塞：真实 Eagle 重载与宿主手工验收待用户完成；未操作桌面，真实搜索测评仍取消。
- 备注：17 个 JS 语法及 29 个前端测试文件通过，完整独立 Edge smoke 连续两次及包渲染安全 smoke 通过；后端 46 项相关测试通过。新版 5006 已通过生产 Service 启动，协议2、授权/索引版本能力、模型加载、无令牌关闭403及6索引版本/0活动任务核验。没有重新索引、真实搜索或创建 Git 提交。新增评分总览、撤销、星标、更新预览及单主题恢复建议，具体见 UPDATE-20261007.md。

### TASK-20261007-003 — 评分总览、收录改分撤销与星标主题

- 状态：ready-for-human
- 目标：实现用户选择的三项整理功能，包括 Ctrl+Z 撤销。
- 背景：用户选定评分总览/只填未评分、收录改分撤销和星标常用主题并要求开始实施。
- 验收条件：总览分批可点击、补空白保护完整分数；连续逆撤销完整恢复新增/重评分/解除排除，写失败可重试、冲突和跨库安全、输入框/面板不劫持 Ctrl+Z；星标持久、仓库及收录目标优先，常用筛选与原选择/位置兼容。
- 涉及文件：js/manualAdd.js、js/topicUndo.js、js/archiveStore.js、js/warehouse.js、index.html、css/style.css、tests/manualAdd.test.js、tests/topicUndo.test.js、tests/archiveStoreUndo.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、UPDATE-20261007.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载与宿主手工验收待用户完成；未操作桌面，无需重启后端。
- 备注：18 个 JS 语法、32 个测试文件及扩充独立 Edge smoke 通过，1100/480 像素评分面板截图已检查。覆盖精确值/0值保护、60条总览及跨批跳转、同主题多步逆撤销、移除恢复/旧路径/新标记、原生快捷键、版本冲突/失败重试/容量/跨库、星标持久/排序/过滤及零额外搜索。撤销仅本会话每库20步、估计载荷总64MiB，星标及评分持久保存；保留原有未提交改动，未创建 Git 提交。

### TASK-20261020-001 — 连续收录优化与快速审片

- 状态：ready-for-human
- 目标：降低重复收录操作成本，并支持主题内按片段持续审阅。
- 背景：用户在本轮检查建议后要求开始制作，按推荐顺序先实施连续收录和快速审片。
- 验收条件：按库记住最近成功目标；展示新增、重复及重新加入影响，默认保留重复原分且允许重评；主题内大预览及键盘保留、移除、评分、跳过、重置；审阅进度持久保存，改分与标记原子提交；重搜、恢复、跨库及写失败安全，退出保持原浏览位置。
- 涉及文件：js/archiveStore.js、js/manualAdd.js、js/topicReview.js、js/search.js、js/warehouse.js、index.html、css/style.css、tests/archiveStoreManual.test.js、tests/manualAdd.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载及宿主手工验收待用户完成，未操作桌面；无需后端修改或重启。
- 备注：19 个 JS 语法、32 个现有测试文件及扩充独立 Edge smoke 通过，后续导航与偏好修正的相关测试已复跑。覆盖重复原分保护与零写入、最近目标及存储不可写降级、审片保留/移除/评分/跳过/重置、重开继续、评分原子撤销、写失败保护、跨库及审片返回仓库后的滚动恢复；存储回归覆盖身份别名、更新保留和仓库包。1100/480 像素审片截图及收录面板截图已检查；未新增测试文件，未访问真实素材、索引或服务。保留已有改动，未创建 Git 提交。

### TASK-20261020-002 — 更新变化预览与单主题历史恢复

- 状态：ready-for-human
- 目标：主题更新先预览再应用，并支持从现有备份恢复单个主题。
- 背景：用户要求继续改进，在连续收录与审片基础上增强更新可控性和历史恢复能力。
- 验收条件：展示新增、消失与人工保留，分批展开；取消保留原结果和编辑表单；写失败直接重试候选、版本冲突及跨库拦截；历史快照校验后仅恢复目标完整状态，版本不回退，其他主题不变，恢复前自动备份。
- 涉及文件：js/archiveStore.js、js/warehouse.js、index.html、css/style.css、tests/warehouseRecovery.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载与宿主手工验收待用户完成，未操作桌面；无需后端修改或重启。
- 备注：19 个 JS 语法、32 个现有测试文件和扩充独立 Edge smoke 通过，后续边界修正相关检查已复跑。覆盖预览取消/嵌套编辑器、零结果及分批展示、写失败零额外搜索重试、版本冲突、提交前后切库、恢复后界面加载失败提示；存储覆盖单主题隔离、分类缺失、重复 ID/跨库/路径穿越/坏资源、历史 fingerprint、恢复前备份、高水位及无 revision 旧快照。1100/480 像素历史预览截图已检查；历史范围沿用整库备份保留策略。未新增测试文件，未访问真实素材、索引或服务；保留已有改动，未创建 Git 提交。

### TASK-20261020-003 — 完整主题副本

- 状态：ready-for-human
- 目标：将已整理主题复制为独立副本，用于尝试不同条件与整理方式。
- 背景：用户要求继续改进，在更新预览与历史恢复之后补充不改变原主题的分支整理入口。
- 验收条件：编辑器内复制已保存完整主题，可改副本名称；保留全部片段、评分、审阅、排除、封面、分类、常用与搜索条件；新身份独立编辑，不触发搜索；取消保留父表单，失败无半成品，冲突和跨库拦截，成功打开副本。
- 涉及文件：js/archiveStore.js、js/warehouse.js、index.html、css/style.css、tests/warehouseRecovery.test.js、tests/warehouse.smoke.js、README.md、AGENT.md、AGENTS.md。
- 依赖/阻塞：真实 Eagle 重载与宿主手工验收待用户完成，未操作桌面；无需后端修改或重启。
- 备注：19 个 JS 语法、32 个现有测试文件及扩充独立 Edge smoke 通过。覆盖完整状态、独立编辑、空旧主题、来源删除/版本冲突、异步读取期间并发写入、损坏资源、写失败重试、跨库拦截、取消保留未保存输入及零搜索请求；1100/480 像素副本弹窗截图已检查。沿用不可变资源和原子写入，不复制会话撤销栈或历史备份；未新增测试文件，未访问真实素材、索引或服务，保留已有改动，未创建 Git 提交。

### TASK-20261020-004 — 动作搜索召回与眨眼时刻核验

- 状态：ready-for-human
- 目标：让“相机穿梭/运镜”和“眨眼”等搜索优先命中真实动作片段，而非静态语义相似画面。
- 背景：静态相机设备画面压过运镜结果；眨眼候选可能只采到睁眼状态。
- 验收条件：多动作描述联合召回；动作证据通过后不被静态相似度阈值删掉；候选核验跨视频分散；眨眼以原帧率连续扫描并如实报告未覆盖区域；无动作证据的静态画面不得作为命中。
- 涉及文件：后端 A_coreUtils/search/temporal_search.py、A_coreUtils/search/text_search_service.py、tests/test_temporal_search.py、AGENT.md；插件 AGENT.md、AGENTS.md。
- 依赖/阻塞：5006 当前未运行，需启动新版后端才可生效；本轮未访问真实素材库、加载模型或控制 Eagle。
- 备注：动作专项与文本搜索服务 30 项、API 36 项后端测试通过；插件 API 传播测试及 JS 语法检查通过。浏览器 smoke 因当前环境缺少 Playwright 未能运行。合成回归覆盖多描述召回、150 帧全覆盖与 3000 帧有界采样、每视频候选上限及低静态分数下保留动作证据；真实模型检索命中率尚待重启服务后实测。保留原有改动，未创建 Git 提交。
