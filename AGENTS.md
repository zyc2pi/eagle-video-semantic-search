# AGENTS.md — Eagle 视频语义搜索插件

本文件是本仓库的 AI 协作入口。开始工作前必须同时阅读根目录的
`AGENT.md`；后者记录项目架构、文件职责、跨仓库契约和已知问题，本文件
记录任务协作方式与执行规则。两者冲突时，以更具体、更新且不违背用户要求
的规则为准。

## Agent skills

### Issue tracker

本仓库不使用外部 Issue 系统。任务直接记录在本文件的“任务记录”章节中。
`to-issues`、`to-prd`、`triage` 等技能应读写该章节，不要调用 GitHub Issues，
也不要擅自创建 `.scratch/` 或 `docs/agents/`。

### Triage labels

使用以下固定状态词，不创建同义状态：

- `needs-triage`：等待维护者评估。
- `needs-info`：缺少信息，等待提出者补充。
- `ready-for-agent`：信息完整，可由自动化代理独立处理。
- `ready-for-human`：需要人工判断或人工操作。
- `wontfix`：确认不处理。

### Domain docs

本仓库采用 single-context 布局：

- `AGENTS.md`：协作规则、近期任务记录和验证要求；历史任务见 `TASKS-ARCHIVE.md`。
- `AGENT.md`：项目领域、架构、关键契约索引及已知问题。
- `docs/contracts/`：AGENT.md 关键契约的分模块详情（search / ui-preview / warehouse /
  index-service）；改动相关行为时在对应文件更新契约。
- `docs/adr/`：需要长期保留的重要架构决策；目录不存在时，仅在确有 ADR
  需要写入时创建。
- 不使用 `CONTEXT-MAP.md`，也不要为当前单一插件拆分多套上下文。

涉及后端修改时，还必须阅读后端仓库自己的 `AGENT.md`。不要把插件仓库的
规则直接覆盖到姊妹项目或后端仓库。

## 任务记录

较早的任务（TASK-20261207-008 及以前）已原样移至 `TASKS-ARCHIVE.md`，
需要追溯旧决策或验证边界时查阅；新任务继续记录在本章节顶部。

### TASK-20261212-002 — 5006 搜索响应和索引覆盖联合优化

- 状态：ready-for-human
- 目标：减少普通文本搜索和重复索引覆盖查询的传输开销，保留完整候选和旧客户端兼容性。
- 背景：Lance 版本未包含跳过与失败清单，普通结果逐条重复字段名。
- 验收条件：新旧响应还原后全量结果一致，覆盖版本不变跳过扫描，独立清单变化时刷新。
- 涉及文件：插件 api、plugin、eagleBridge，后端 api_v1、index_revision，相关测试及契约。
- 依赖/阻塞：5006 未运行，未启动宿主或服务，真实素材效果未测。
- 备注：后端 70 项、前端 7 组定向单元和 Edge filter、batch 通过。3 万条合成搜索响应 17,261,235 → 378,572 字节，7 万路径同版本复查 121 字节。见 [工程报告](docs/history/ENGINEERING-REVIEW-20261212.md)。配套后端提交 `1ac0f55`，插件与 TASK-20261212-001 一并提交。

### TASK-20261212-001 — 搜索传输、索引状态、仓库恢复与预览缓存审计改良

- 状态：ready-for-human
- 目标：阻止恢复时损坏资源和旧编辑版本生效，减少大库重复传输和缓存驻留，修复自动索引与副本、封面状态不一致。
- 背景：文本响应包含重复结果组，Lance 版本不覆盖跳过和失败清单，分批浏览过的路径未共同核验，预览图旧响应可能按新指纹写回。
- 验收条件：完整主列表不变，旧版本写入被拒，覆盖读取能识别同版本清单变化，自动任务不重传待确认提交，跨范围正确去重，损坏封面可回源。
- 涉及文件：js 下 archiveStore、warehouseRecovery、plugin、search、searchCache、evalRecorder、thumbLoader、thumbDiskCache、warehouseCards，相关测试和四份契约。详见 [工程改良报告](docs/history/ENGINEERING-REVIEW-20261212.md)。
- 依赖/阻塞：未在 Eagle 宿主和真实 5006 服务上验收。界面仍限制导入 128 MiB 以内的仓库包，超限导出已提示。
- 备注：17 个差异 JS 文件语法检查、18 组定向单元与 8 组 Edge 冒烟通过。10 万条合成结果的 JSON 解析中位数 205 → 117 ms，连续 8 份十万条合成查询的缓存堆增量 189 → 47 MiB。与 TASK-20261212-002 一并提交。

### TASK-20261208-013 — 修复搜索仓库每次切入反复加载与封面破图

- 状态：ready-for-human
- 根因：存量 39 个主题清单均无 `summary.coverMatch` 且 30 个为 gzip 资源，`ArchiveStore.readCoverMatchAsync` 前 8 KiB 文本读取遇 gzip 魔数必然失败，退回整文件校验/解压/解析全部片段（前 12 张卡主线程耗时 ~1.4 s，全部 39 张约 4.5 s）；切换分类/常用/筛选/视图会重建 `#warehouse-grid` 重复触发上述流程；`WarehouseCards` 在封面地址就绪前就将可见 `<img>` 插入 DOM 导致加载期显示破图与 alt 文本；进入主题或搜索时 `Search` 调用 `ThumbLoader.clear()` 会一并清空仍在排队/懒加载中的仓库封面。
- 修改：
  - `js/archiveStore.js`：`readCoverMatchAsync` 对 gzip 资源改用流式 `zlib.createGunzip()` 仅解压首条片段后立即销毁流，并按不可变资源路径做有界内存缓存；`list()`/`listAsync()` 保留不可枚举 `_fingerprint`。本机 39 主题实测冷读由 ~4.5 s 降至 29 ms，二次命中 0 ms。
  - `js/dom.js` / `js/thumbLoader.js` / `js/search.js`：`LazyLoad` 与 `ThumbLoader` 支持作用域隔离（默认 `'search'`，仓库使用 `'warehouse'`），搜索换页 `ThumbLoader.clear()` 不再取消仓库封面，仍共用 6 并发池；新增同步内存缓存查询 `ThumbLoader.cached(url)` 与 `immediate` 跳过二次观察器。
  - `js/warehouseCards.js`：缓存已解析封面元数据（按库/主题/revision/updatedAt 隔离），命中内存缩略图时构建卡片即同步直出；异步加载期间先不插入未就绪 `<img>`（解码前隐藏），消除破图；`reuse()` 自动续载未完成或失败的封面。
  - 同步 `docs/contracts/warehouse.md`、`tests/warehouseResources.test.js`、`tests/thumbnailLoader.test.js`。
- 验证：全部 44 个 `js/*.js` `node --check` 语法检查、`git diff --check`、全量 36 组单元测试（含新增 gzip 流式首帧读取、`_fingerprint` 保留及 `ThumbLoader`/`LazyLoad` 作用域隔离回归），以及 7 组 Edge 冒烟测试（`smoke:batch`、`smoke:collection`、`smoke:selection`、`smoke:projects`、`smoke:category`、`smoke:layout`、`smoke:result_selection`）全部通过。待在 Eagle 窗口中重载插件验收。

### TASK-20261208-012 — 仓库 gzip 兼容修复、存量无损瘦身、后端分级闲置释放与实测基线

- 状态：ready-for-human
- 修改：
  - 插件 `js/archiveStore.js`：`zlib` 与 `Buffer` 改为安全降级加载（修复无 `zlib`/`Buffer.from` 的浏览器冒烟夹具报 `Unexpected module: zlib` 崩溃）；`readCoverMatchAsync` 复用 `NodeBuffer` 并按能力判断；`sweepAssets` 对 > 1 MiB 非自有备份先读前 512 字节识别 v1 单文件内嵌备份，避免重启后首次保存全量读取 138 MB `legacy-v1.json`。同步 `docs/contracts/warehouse.md`。
  - 后端 `A_coreUtils/search/model_manager.py`：闲置回收拆为两级——GPU 模型默认 600s 释放（`VSS_MODEL_IDLE_SECONDS`），CPU Lance 特征缓存默认 3600s 释放（`VSS_CACHE_IDLE_SECONDS`，0 不因闲置清空），消除 10 分钟后反复冷读索引；补回归单测 `tests/test_search_reliability.py`（`IdleReleaseTierTests`）并同步后端 `AGENT.md`。
  - 本机数据维护：将 `legacy-v1.json`（137.7 MB）校验压缩归档至 `.ui-backup/warehouse-pre-gzip-20261208/legacy-v1.json.gz`（13.9 MB）；对存量 94 个 ≥256 KiB 纯 JSON 资源逐个 gzip level 3 压缩并逐字节校验，原子更新清单（30 处）与 12 份备份（360 处）引用并经真实 `ArchiveStore` 校验全部 39 个主题与 12 份备份后清理旧未压缩文件，再释放 640.2 MB。`warehouse/` 总占用由最初 1647 MB → 879.5 MB → **101.6 MB**（降幅 93.8%）。
- 实测（本机 10 万场景真实 `eagle_v2` 索引，5006 在线只读探测）：文本冷启 `9534 ms`（模型加载 4405 ms + 索引冷读 1423 ms + 打分 302 ms + 收集/91 MB 响应传输 ~3.4 s），文本温热 `4042 ms`（索引缓存 0.2 ms、GPU 编码上传打分仅 244 ms，主要耗时在 `threshold=0` 全库返回 100,181 条 / 91 MB 响应），时序搜索（阈值 11）`559 ms`；压缩后仓库 `listAsync` 39 个主题仅 `8 ms`，最大主题「黑暗仪式」（62,727 片段）异步 `hydrateEntry` `457 ms`。本机虚拟内存现状：31.7 GB 物理内存，系统自动管理页面文件 28.7 GB（峰值 15.2 GB），C/D 盘空间充裕。
- 验证：插件全量 36 组单元测试、`node --check js/*.js`、`git diff --check`、6 组 Edge 冒烟（`smoke:batch`/`smoke:collection`/`smoke:selection`/`smoke:relations`/`smoke:result_selection`/`smoke:category`）全部通过；后端 82 项单元测试（`test_search_reliability`/`test_api_v1`/`test_scene_query`/`test_eagle_lifecycle`）全部通过。待在 Eagle 设置页重启 5006 服务并重载插件窗口以加载最新前后端代码。

### TASK-20261208-011 — 主题资源 gzip 存储、资源回收实测、清理孤儿资源

- 状态：ready-for-human
- 选型：先实现「字符串表 + 键序表」紧凑编码（体积 35%），会话沙箱实测 V8 中 JS 解码 290 ms 对比原生 `JSON.parse` 85 ms（2 万片段），读取反而变慢 3 倍，弃用。改为 gzip level 3：体积 6.3%（真实数据估计 6～9%），解压 37 ms / 16 MB，同步读取总耗时约 +25%，异步读取解压在线程池。
- 修改：`js/archiveStore.js` 新增 `serializeAsset`/`parseAssetRaw`/`parseAssetRawAsync`/`decodeAssetAsync`，所有资源读取改为按字节；`saveAsset` 写入 Buffer 时不带编码；`require('buffer')` 以兼容后台 vm 上下文。契约见 `docs/contracts/warehouse.md`。
- 实测（会话沙箱运行真实 archiveStore.js，`require('process')` 仅在测试副本中替换）：2 万片段主题保存、懒加载、`hydrateEntry`、`readCoverMatchAsync`、仅元数据写入不重写资源、`addMatches` + `undoMatches` 逐字节还原、小资源保持纯 JSON、仓库包导出/导入、备份有效、旧纯 JSON 大资源可读，17 项全部通过。TASK-010 资源回收：保留 1 份备份、资源回溯 3 天后，6 个资源回收 3 个，被清单/备份引用的资源全部保留，主题与备份可正常读取。
- 清理：校验当前清单与全部备份引用的 157 个资源全部存在且 SHA-256 一致、177 个暂存孤儿均未被引用后，删除 `.ui-backup/orphan-assets-20261208`（767.8 MB）。仓库目录由 1647 MB 降至 879.5 MB；现有资源不批量转码，随主题更新逐步改为 gzip，旧文件由资源回收清理。
- 未完成：各搜索类型耗时实测——5006 服务未运行，会话环境无法启动进程。待开启「评测记录」后按 `evaluation/<日期>.json` 分析。仍需运行 `node tools/run-tests.js`（尤其 `archiveStore*.test.js`、`warehouseResources`、`archiveStoreWorker`）及 `smoke:batch`、`smoke:topics`。

### TASK-20261208-010 — 存储与索引统计性能

- 状态：ready-for-human
- 实测（本机数据）：仓库 1647 MB，其中资源目录 334 个 / 1491 MB，仅 157 个被当前清单或备份引用，177 个 / 768 MB 为孤儿（备份淘汰后从不回收）；最大主题资源 53 MB / 62,727 片段，单次解析约 0.56 s（Python 测得），`source_lance`、`matched_queries`、`video_path`/`video_name` 占体积约 75%，字典化无损压缩可降至 36%、解析约减半（未实施，见下）。备份目录 `legacy-v1.json` 137.7 MB（v1 内嵌 matches），此前每次保存淘汰备份时都会被完整解析。service.log 中每次开窗读取两次全量 `index/contents`，自动索引每 10 分钟再读一次。
- 修改：`js/archiveStore.js` 新增提交后资源回收 `sweepAssets`（引用集含全部备份、24 h 宽限、6 h 节流、备份引用缓存）与复用资源时 `touchAsset`；`backups(nameFilter)`，淘汰旧备份只解析自有备份。`js/plugin.js` `countMissingVideos` 按索引 revision 缓存覆盖清单。一次性将 177 个孤儿资源（767.8 MB）移至 `.ui-backup/orphan-assets-20261208/`（可还原，确认无误后删除）。
- 未实施（需可运行测试后再做）：主题资源字典化编码（需保持 undo 使用的 `JSON.stringify(match)` 键序、`readCoverMatchAsync` 前 8 KiB 局部读取、后台进程与仓库包兼容）；后端 Lance 缓存随模型闲置释放而失效（日志 186 次冷读）与 WinError 1455 页面文件不足，属后端/系统配置。
- 验证：`js/*.js` 沙箱语法解析；孤儿判定与移动用独立 Python 复核（剩余 157 个资源与引用集完全一致）。待运行 `archiveStore*.test.js`、`warehouseResources`、`archiveStoreWorker`、`smoke:batch`、`smoke:topics`。

### TASK-20261208-009 — 交互结构调整：选中操作浮动栏、入口去重、导航、按键分发、筛选分层

- 状态：ready-for-human
- 修改：`index.html` 选中操作栏移出视图栏，改为结果区底部 `#selection-dock`（含「更多」= `#result-selection-menu`）；`#view-sort` 本体移到视图栏，删除 `#vb-threshold`/`#vb-sort` 镜像；主题阈值改名「最低分」；预览主按钮「添加此片段」、浮动栏主按钮「添加所选」；侧栏「新搜索」改「搜索」并新增搜索框清空按钮 `#btn-query-clear`；筛选弹层分「结果内筛选」与「更多条件」。`js/search.js` 新增统一按键分发 `handleResultKeys`（替换原 document 与 `#results` 两处 keydown）、`cancelUserSearch`（loadResults、`Warehouse.open/load` 调用），删除镜像同步。`js/plugin.js` 删除镜像接线、接清空按钮、快捷键帮助 Esc 说明。`js/warehouse.js` 打开仓库/主题前取消等待中的新搜索。`css/style.css` 6.10 节，删除视图栏镜像与旧 `.selection-bar` 样式。契约见 `docs/contracts/ui-preview.md`。
- 验证：全部 44 个 `js/*.js` `node --check` 语法检查、`git diff --check`、全量 36 组单元测试（`node tools/run-tests.js`，含 `searchReliability`）、以及 15 组 Edge 无头浏览器冒烟测试（`smoke:result_selection`、`smoke:selection`、`smoke:batch`、`smoke:layout`、`smoke:preview`、`smoke:scope`、`smoke:projects`、`smoke:filter`、`smoke:collection`、`smoke:aesthetics`、`smoke:extensions`、`smoke:session_scope`、`smoke:relations`、`smoke:theme`、`smoke:settings`）全部一次通过（0 失败）。待在 Eagle 窗口中重载验收。

### TASK-20261208-008 — 视图栏单行排版

- 状态：ready-for-human
- 修改：以图搜来源胶囊只显示「以图搜」，完整查询放 title；来源胶囊限宽 180px（中等宽度 140px）。`.results-pane` 宽 760～1320px 加 `medium-viewbar`：选中操作栏只留「添加到主题」「找更像」，阈值滑条缩短；排序与条数不收缩、成组靠右。其余项仍在「整理所选」/右键菜单中。
- 验证：语法解析、CSS 配平。待复跑 `smoke:layout`、`smoke:result_selection`。

### TASK-20261208-007 — 预览操作区合并精简

- 状态：ready-for-human
- 修改：`index.html` 预览区原「播放行 / 以此画面找 / 颜色 / 反馈」四行合并为一行：逐帧 · 找相似 · 找接续 ▾ · 更多这类（不要这类）· 更多找法 ▾ · 添加到主题；按构图找、找同向运镜、以片找同色、从画面取色与色板收入 `#preview-find-menu`（所有原 id 保留）。去掉分组小标题。`js/plugin.js` 新菜单加入预览菜单 fixed 定位与滚动关闭。`css/style.css` 6.8 节：顶部预览单行不换行，侧栏中逐帧与主按钮同行、找法下一行。定位行（在全部中显示 / 文件夹 / ⋯ / 收起预览）不变。
- 验证：语法解析、HTML/CSS 配平。待复跑 `smoke:preview`（预览按钮行序断言）、`smoke:search`（接续菜单）、`smoke:projects`。

### TASK-20261208-006 — 搜索结果已出仍卡「正在核对文件副本…」修复

- 状态：ready-for-human
- 根因：普通文本搜索按 `threshold: 0` 拉回全库 10 万条原始场景，`js/search.js` `scheduleFileHashes()` 将未筛选的全部 `lastMatches`（而非当前可见结果）整批交给 `FileDedup.prepareFileHashes()`；`js/fileDedup.js` 按 0.1 秒粒度与分辨率归桶（7 万 1080p 短视频几乎全部撞桶）并串行 `for ... await` 读盘，且 `runCaptured()` 一直 `await hashBatch.ready` 才解锁界面。
- 修改：
  - `js/search.js`：拆分 `filterPreDedupIndices()`，让 `scheduleFileHashes()` 仅对前置筛选后的可见候选集做增量核对（记录 `checkedPaths`，收紧筛选不重跑，放宽阈值或范围时增量补核新露出的路径并保留已算哈希），同时复用 `preIdxs` 避免 `render()` 重复遍历全量数据；`runCaptured()` 在非评测模式下最多等待 1.5 秒即解除界面锁定，超长任务转后台静默完成并保留滚动位置局部刷新，评测模式仍严格等待核对完成。
  - `js/fileDedup.js`：将 `fileContentFingerprint` 与大文件完整校验改为 8 并发池执行；`FILE_FINGERPRINT_CACHE_MAX` 提至 8000；`byMedia` 时长桶细化至 0.05 秒并在桶内按文件大小升序做邻近剪枝（容差 `max(64 KiB, 5%)`），避免同分辨率同时长但体积相差悬殊的无关视频打开读盘。
  - 同步 `docs/contracts/search.md` 与 `tests/dedupFiles.test.js`（新增同分辨率大体积差不读盘、低分隐藏项不读盘及放宽阈值后增量补核去重回归）。
- 验证：`js/search.js`、`js/fileDedup.js`、`tests/dedupFiles.test.js` 语法检查，定向单元测试（`dedupFiles`/`searchReliability`/`searchRecipe`/`scopeSelection`），Edge 无头浏览器 `smoke:filter` 与 `smoke:projects` 冒烟及 `git diff --check` 全部通过。需在 Eagle 中重载插件窗口验收。

### TASK-20261208-006 — 方案 B 回归收口

- 状态：ready-for-human
- 修改：`smoke:result_selection` — 整理/右键菜单恢复「评估美学分 → 添加到主题 → 从主题移除 → 调整评分」顺序，`#btn-clear-selection` 移回菜单（独立分组），选中操作栏 ✕ 改为 `data-proxy` 代理。`smoke:layout` — `.results-pane` 宽度 < 760px 时加 `compact-viewbar`，隐藏阈值/排序镜像、来源胶囊缩至 140px、选中操作栏只留首个常用动作；`.preview-playbar` 增加 `flex-wrap: wrap` 防止 480px 窄窗下 `.inspector`（160px）横向溢出 6px。阈值镜像仅在文本结果显示（`#view-bar[data-result-kind]`）。预览中 ↑/↓ 改由全局监听兜底（焦点不在卡片也可按列切换，视频控件除外），方向键到渲染末尾先 `renderNextChunk()`。`#color-menu` 类名变化时刷新生效筛选胶囊。`js/dom.js` toast 事件绑定改为可选调用，修复 `tests/indexRetry.test.js` 假节点缺少 `addEventListener`。
- 验证：全部 44 个 `js/*.js` `node --check` 语法检查、`git diff --check`、全量 36 组单元测试（`node tools/run-tests.js`）、以及 10 组 Edge 无头浏览器冒烟测试（`smoke:layout`、`smoke:result_selection`、`smoke:preview`、`smoke:selection`、`smoke:filter`、`smoke:scope`、`smoke:projects`、`smoke:collection`、`smoke:theme`、`smoke:settings`）全部通过。待在 Eagle 窗口中重载验收。

### TASK-20261208-005 — 灵感镜头检索提速与展示数量自选（默认 20）

- 状态：ready-for-human
- 根因：灵感抽取调用 `/api/v1/search_feedback` 时写死 `threshold: 0`、默认带 `include_file_copies: true`，配合较宽 `visualMargin`（如 40）会在 10 万场景库上全量构造 10 万条 Python 字典并在 `file_dedup.py` 凑满 `top_k` 后继续对数万个无关 MP4 逐个 `open()` 读文件头；同时抽灵感期间后台自动检查新素材未避让。
- 修改：
  - 后端：`A_coreUtils/search/file_dedup.py` 新增 `DEFAULT_COPY_SCORE_MARGIN = 2.0`，凑满 `top_k` 且 `include_copies=True` 后跳过分差超容差的低分长尾并以轻量 `os.stat` 过滤绝对不可能匹配的候选，避免无效 `open()`；`A_coreUtils/embedding/embedding_model.py` 的 `search_by_vector(s)` 新增可选 `max_results`，在 NumPy 层稳定截断后再构造字典；`A_coreUtils/search/scene_query_service.py`（含 `scene_vectors` 按帧号预过滤）与 `A_coreUtils/search/visual_search_service.py` 传入安全候选上限，极端重复场景自动回退全量。
  - 前端：`js/api.js` 支持按请求控制 `includeFileCopies` 与 `topK`；`js/editProjects.js` 灵感召回关闭副本保留与结果分组、复用 `Bridge.cachedIdMap()`、派发 `project-draw-busy` 并暴露 `isBusy()`；`js/warehouseUpdates.js` 自动检查新素材避让灵感抽取；`index.html` 与 `js/editProjects.js` 在灵感面板新增「展示数量」下拉（10/20/30/50/80/100，默认 20，按项目持久化到 `defaults.inspirationCount`，候选池配额与去重记忆上限随之自适应）。同步 `docs/contracts/search.md`、`tests/smoke/editProjects.js`、`tests/test_file_dedup.py` 与 `tests/test_scene_query.py`。
- 验证：后端 94 项定向单测（`test_file_dedup`/`test_scene_query`/`test_api_v1`/`test_frame_query`/`test_search_reliability`/`test_search_scope`）通过；100,587 场景 / 356,040 向量真实索引（`threshold=0, relative_margin=40`、冷指纹缓存）实测单次反馈检索由 ~74 秒降至 `465.2 ms`（无副本）/ `478.2 ms`（含副本 206 条）。前端语法检查、定向单测（`api`/`reliability`/`searchRecipe`/`scopeSelection`/`dedupFiles`）、Edge `smoke:projects` 冒烟及两仓库 `git diff --check` 通过。需在 Eagle 中重启 5006 服务并重载插件验收。

### TASK-20261208-005 — 前端交互重构（方案 B：筛选、整理、审片、预览、仓库与弹窗）

- 状态：ready-for-human
- 方案：会话产出《前端交互与视觉优化方案》方案 B。为保留 smoke 契约，阈值/排序采用镜像控件而非移出原菜单；选中操作栏位于视图栏内（不浮动覆盖卡片）；命令统一采用 `data-proxy` 代理原按钮，未另建命令表文件；顶栏面包屑合并与项目上下文条重排未做，改为视图栏「检索来源」胶囊。
- 修改：`index.html`（视图栏来源/镜像/选中操作栏/生效筛选、整理菜单分组、预览区四层与主按钮与快捷键提示、范围与结果内搜索弹窗、人工收录两栏、项目 tab 图标、搜索框提示精简）；`js/search.js`（来源、生效筛选胶囊、镜像同步、网格键盘导航与焦点回归、卡片时长/预览按钮文案、就绪引导补语法提示）；`js/plugin.js`（镜像与代理按钮接线、快捷键提示开关、分组快捷键帮助）；`js/shortcuts.js`（`scope`、`describe/getDocs`）；`js/warehouseCards.js`（选封面直达预览）；`js/warehouseNavigation.js`（`.library-compact`）；`css/style.css` 新增第 6 节。契约见 `docs/contracts/ui-preview.md`。
- 验证：全部 `js/*.js` 经本会话沙箱解析器语法检查通过（等同 `node --check` 的语法层面）；HTML 标签配平、CSS 花括号配平。未运行单元测试、Edge 冒烟与 `git diff --check`，未在真实 Eagle 窗口中重载验收。重点回归：`smoke:preview`（预览按钮行序与 28px 高度断言）、`smoke:selection`/`smoke:batch`（右键菜单与 `#btn-clear-selection` 位置）、`smoke:scope`、`smoke:projects`、`smoke:search`。

### TASK-20261208-004 — 搜索中按钮可点击取消

- 状态：ready-for-human
- 修改：可取消的搜索请求进行中，`#btn-search` 保持可点（`.cancellable`，悬停显示红底「取消搜索」），点击调用 `Search.cancel()`；新增 `Search.isCancellable()`。顶栏 `#search-phase` 与 `#btn-cancel-search` 隐藏（元素保留，阶段文字仍用于空白区）。回车、标签胶囊、项目搜索等程序化点击在 `Search.isBusy()` 时不触发，避免误取消。
- 验证：未运行测试，未在真实 Eagle 窗口中重载验收。

### TASK-20261208-003 — 仓库卡片去掉新增提示，仓库页与预览详情精修

- 状态：ready-for-human
- 修改：`js/warehouseCards.js` 仓库卡片不再显示「本次新增 N 个片段」（`newKeys` 存档数据与主题内片段的「本次新增」角标保留）。`css/style.css`：仓库卡片封面悬停轻微放大、分类徽标与标题首行对齐、素材/片段数用正文色与日期区分层次、操作行与正文左右对齐；筛选栏视图切换靠右。素材详情标题吸顶，分区标题改小号加字距，信息项标签改小号；侧栏预览视频圆角加轻投影，工具行行距与下方操作行、信息分区间距加大。
- 验证：CSS 花括号配平。未运行冒烟测试，未在真实 Eagle 窗口中重载验收。

### TASK-20261208-002 — 搜索页空白区与搜索进行中状态

- 状态：ready-for-human
- 修改：`js/search.js` 新增空白区状态（`setServiceState`/`setIndexSummary`/`refreshWelcome`）：未搜索时按服务启动中/未连接（「打开设置」）/建索引中/库未索引（复用 `#btn-index-primary`，沿用全库确认）/就绪（示例查询胶囊，点击填入并搜索，另提示未索引新视频数）显示标题、说明与操作，状态键不变时只同步按钮可用性不重建节点；主题页（`data-topic`）不覆盖。无结果提示改为标题 + 说明，组合筛选无结果提供「清除筛选」（复用 `#result-filter-clear`）并显示被筛掉的片段数，`Search.restoreState(null)` 等未搜索会话显示引导而非「没有匹配结果」。可取消的搜索请求进行中 `.results-pane.searching`：空白区显示转圈与当前阶段（`data-phase`），已有结果淡化并禁用点击、结果栏底部显示进度条；打开主题等本地加载不显示。取消等待的阶段文字 4 秒后清除。`js/plugin.js` 在服务状态、索引覆盖统计更新及 `updateButtons` 时同步。`css/style.css` 补齐此前无样式的 `#search-phase`、`#btn-cancel-search`。
- 验证：三份脚本括号/模板字符串配平对比备份、CSS 花括号配平。未运行 `node --check`、单元测试与 Edge 冒烟，未在真实 Eagle 窗口中重载验收。

### TASK-20261208-001 — 界面精修：弹层可见性、动效与确认交互

- 状态：ready-for-human
- 备份：修改前的 `index.html`、`css/`、`js/` 原样复制到 `.ui-backup/20261208-1235/`（已加入 `.gitignore`）。
- 修改：`css/style.css` 新增 `--star`、`--ok-text`/`--ok-soft`、`--duration-slow`、`--ease-out` 变量，替换 4 处硬编码星标色；修复白底弹层/弹窗内以 `var(--bg)` 作悬停或底色导致浅色模式不可见的问题（历史下拉、索引方式菜单、文件夹树展开按钮、仓库视图切换、分类徽标、备份回收站策略区/计数/行悬停/底栏）；文件夹树、主题编辑文件夹列表、分类选择器、统计摘要、存档行、模型管理条目改为填充分区不加描边，模型徽标改用变量色；仓库卡片操作按钮统一 28px，分组结果间距与网格一致；新增弹窗、菜单、提示条入场动画和页面切换淡入（页面与菜单只用透明度/位移，不改变尺寸，不建立 fixed 定位参照），并在 `prefers-reduced-motion` 下关闭。`js/dom.js` 提示条到时淡出、悬停暂停、点击关闭，错误默认停留 5 秒；通用确认弹窗支持点击遮罩取消，危险确认默认聚焦「取消」。
- 验证：CSS 花括号配平检查。未运行 `node --check`、单元测试与 Edge 冒烟，未在真实 Eagle 窗口中重载验收。

新增任务时使用下面的格式，编号采用 `TASK-YYYYMMDD-NNN`；同一天从 `001`
递增。只修改本章节中的任务条目，不要把临时进度写入其他规则章节。

```markdown
### TASK-YYYYMMDD-NNN — 简短标题

- 状态：needs-triage
- 目标：一句话描述要实现的结果。
- 背景：说明问题、用户场景和必要上下文。
- 验收条件：列出可以验证完成与否的条件。
- 涉及文件：列出已知文件；未知时写“待定位”。
- 依赖/阻塞：没有则写“无”。
- 备注：记录重要判断，不写流水账。
```

完成任务后保留记录，并在备注中写明验证结果和相关 Git 提交；不要直接删除
历史任务。需要取消时将状态改为 `wontfix` 并说明原因。

## 工作规则

- 用户使用中文时默认使用中文，结论优先，表达简洁。
- 本机是 Windows，默认使用 PowerShell；搜索文件和文本优先使用 `rg`。
- 手工编辑源码、配置和文档必须使用 `apply_patch`，保持 UTF-8 无 BOM。
- 修改前先查看 `git status`。仓库可能存在用户尚未提交的修改，必须保留并
  避免覆盖；提交前只暂存本次任务明确涉及的文件。
- 禁止擅自执行 `git reset --hard`、`git checkout --`、递归删除等破坏性操作。
- 不要读取、输出或提交 `config.json` 中的密钥，也不要在回复或日志中泄露
  `service.log` 里的敏感内容。
- 改动保持聚焦。插件和 Python 后端是两个独立 Git 仓库；只有功能契约确实
  需要双侧同步时才同时修改，并分别检查状态和验证。
- 诊断问题时遵循“复现 → 缩小范围 → 提出假设 → 验证 → 修复 → 回归测试”，
  不凭猜测直接改代码。
- 修改后必须运行与风险相称的语法检查或测试；无法运行时明确说明原因。

## 验证

按本次改动选择相关文件的语法检查与已有测试；纯文档修改检查差异即可。
以下为全量检查参考，常规局部修改不默认全跑，也不为凑覆盖新增测试文件。

交付时区分实现检查、5006 服务已加载修改，以及真实素材检索效果。后端修改
属于已授权修复且需要启动或重启时，核对实际服务实例再完成加载与健康检查；
用户要求暂停、禁止宿主操作或已取消真实搜索测评时继续遵守，不能用本条扩权。
动作查询当前使用普通文本搜索，专项连续帧核验已按用户要求移除（TASK-20261021-002）。
以后接入通用视频模型时，须另行授权真实素材效果验收，区分动作过程与静态姿态。
离线搜索质量工具及真实测评边界见 `EVALUATION.md`，合成测试不能替代命中率。

插件仓库没有构建步骤，全量 JavaScript 语法检查和现有测试参考：

```powershell
$files = Get-ChildItem -LiteralPath js -Filter *.js
foreach ($file in $files) {
  node --check $file.FullName
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$tests = Get-ChildItem -LiteralPath tests -Filter *.test.js
foreach ($test in $tests) {
  node $test.FullName
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
```

涉及后端 Python 时，在后端仓库使用其便携 Python 运行相关测试；范围较大时
运行完整测试：

```powershell
$exe = Resolve-Path -LiteralPath '.\python\python.exe'
$args = @('-m', 'unittest', 'discover', 'tests')
& $exe @args
exit $LASTEXITCODE
```

后端代码修改后需要重启 5006 搜索服务才会生效；是否操作依当前任务授权和
已有停止要求决定。涉及 UI 交互且获准操作宿主时，按改动范围在 Eagle 中
重载并检查对应入口；未获准或无法检查时记录尚未验证的范围。
