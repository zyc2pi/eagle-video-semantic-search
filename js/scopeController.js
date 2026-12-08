function createScopeController(isVisible) {
  const { $, esc, toast } = Dom;
  // ---------- 搜索范围选择器（整库 / 跟随 Eagle 选中 / 指定 / 排除，均递归子文件夹）----------
  let scopeDialogChecked = new Set(); // 对话框内当前勾选的文件夹 id
  let scopeDialogExpanded = new Set(); // 展开状态按素材库记在本机，重新打开沿用
  let scopeFolderRoots = [];
  let scopeDialogTarget = null;
  let scopeLocatedIds = new Set(); // 「勾选 Eagle 当前选中文件夹」定位到的行，高亮提示
  const scopeExpandedKey = () => `scopeFolderExpanded:${SearchRecipe.normalize(eagle.library.path)}`;

  function loadScopeExpanded() {
    try {
      const ids = JSON.parse(localStorage.getItem(scopeExpandedKey()) || '[]');
      return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []);
    } catch { return new Set(); }
  }

  function saveScopeExpanded() {
    try { localStorage.setItem(scopeExpandedKey(), JSON.stringify([...scopeDialogExpanded])); } catch { /* 仅为便利，失败不影响范围 */ }
  }
  let scopeOperation = 0;
  let applyingScope = null;
  let scopeContextGeneration = 0;
  // 实时跟随最近一次读到的 Eagle 选中文件夹：null 表示未开启或尚未读取，[] 表示未选中。
  let followedFolders = null;
  let followedKey = null;
  let followPolling = false;
  const FOLLOW_POLL_MS = 1500;
  const isFollowActive = () => Config.get().scopeFollow && !!followedFolders?.length;

  function updateScopeButton() {
    const cfg = Config.get();
    // 固定范围（弹窗选择）
    let label = '整个库';
    if (cfg.scopeMode === 'custom') label = `指定 ${cfg.scopeFolderIds.length} 个文件夹`;
    else if (cfg.scopeMode === 'exclude') label = `排除 ${cfg.scopeFolderIds.length} 个文件夹`;
    if (cfg.scopeExcludeFolderIds.length) label += `，另排除 ${cfg.scopeExcludeFolderIds.length} 个`;
    const overridden = isFollowActive();
    const inspiration = Search.hasInspirationScope();
    for (const id of ['btn-scope', 'topic-filter-scope']) {
      $(id).textContent = inspiration ? '本批灵感 · 全部候选' : label;
      $(id).classList.toggle('scoped', !inspiration && (cfg.scopeMode !== 'all' || cfg.scopeExcludeFolderIds.length > 0));
      $(id).classList.toggle('overridden', !inspiration && overridden);
      $(id).title = inspiration ? '显示本批召回的全部候选。点击可调整文件夹范围。'
        : overridden ? '实时跟随 Eagle 选中文件夹时，固定范围暂不使用（另排除的文件夹仍生效）' : '选择固定搜索范围（含子文件夹）';
    }
    const projectScopeBtn = $('project-page-scope');
    if (projectScopeBtn) projectScopeBtn.textContent = `范围：${label}`;
    if (typeof EditProjects !== 'undefined') EditProjects.syncContextBanner?.();
    // 实时跟随（独立开关）
    let status = '';
    if (inspiration && cfg.scopeFollow) status = '本批灵感暂不跟随';
    else if (cfg.scopeFollow) {
      if (!followedFolders) status = '读取中…';
      else if (!followedFolders.length) status = 'Eagle 未选中文件夹，使用固定范围';
      else status = `当前「${followedFolders[0].name}」${followedFolders.length > 1 ? `等 ${followedFolders.length} 个` : ''}`;
    }
    for (const [box, text] of [['scope-follow', 'scope-follow-status'], ['topic-scope-follow', 'topic-scope-follow-status']]) {
      $(box).checked = !inspiration && cfg.scopeFollow;
      $(text).textContent = status;
      $(text).title = status;
    }
  }

  function rememberFollowed(followed, key) {
    followedFolders = followed;
    followedKey = key ?? null;
  }

  const scopeChoiceKey = (library) => `eagle-semantic-scope:${SearchRecipe.normalize(library)}`
    + (typeof EditProjects !== 'undefined' && EditProjects.identity() ? ':' + EditProjects.identity() : '');

  function saveScopeChoice(library, config = Config.get()) {
    const { scopeMode, scopeFollow, scopeFolderIds, scopeExcludeFolderIds } = config;
    try {
      localStorage.setItem(scopeChoiceKey(library), JSON.stringify({ scopeMode, scopeFollow, scopeFolderIds, scopeExcludeFolderIds }));
    } catch (error) { console.warn('[Scope] 保存范围失败', error); }
  }

  function resetSearchScope({ restore = false } = {}) {
    scopeOperation += 1;
    rememberFollowed(null, null);
    const library = eagle.library.path;
    Config.setScope({ scopeLibrary: library });
    if (restore) {
      try {
        const saved = JSON.parse(localStorage.getItem(scopeChoiceKey(library)) || 'null');
        if (saved) Config.setScope({ ...saved, scopeLibrary: library });
      } catch (error) { console.warn('[Scope] 恢复范围失败', error); }
    } else saveScopeChoice(library);
    Search.setScopeFilter(null, library);
    updateScopeButton();
  }

  /* 实时跟随：窗口打开期间定时读取 Eagle 选中文件夹，变化时立即重算本地筛选。
     正在搜索或页面切换时跳过，下一轮再试。 */
  async function pollFollowedFolders() {
    if (!isVisible() || !Config.get().scopeFollow || applyingScope !== null || followPolling || Search.isBusy()) return;
    followPolling = true;
    try {
      const target = scopeContext();
      const operation = scopeOperation;
      const cfg = Config.get();
      const snapshot = await SearchRecipe.scopeFromConfig(cfg);
      if (operation !== scopeOperation || snapshot.followKey === followedKey || !isVisible() || !isScopeContextCurrent(target)) return;
      await applySessionScope(cfg, target, () => isVisible(), snapshot);
    } catch (error) {
      console.warn('[Scope] 实时跟随读取 Eagle 选中文件夹失败', error);
    } finally {
      followPolling = false;
    }
  }

  async function setScopeFollow(enabled) {
    const cfg = Config.get();
    try {
      await applySessionScope({ ...cfg, scopeFollow: enabled }, scopeContext());
    } catch (error) {
      toast(error.message, true);
      updateScopeButton();
    }
  }

  /* 首次进入或换库时，读取该库上次选择的范围。 */
  function resetScopeIfLibraryChanged() {
    const cfg = Config.get();
    if (cfg.scopeLibrary !== eagle.library.path) resetSearchScope({ restore: true });
  }

  function scopeContext() {
    return { library: eagle.library.path, generation: scopeContextGeneration, page: document.body.dataset.page,
      topic: document.body.dataset.topic === 'true' ? Warehouse.getScopeContext() : null };
  }

  function isScopeContextCurrent(target) {
    if (target.library !== eagle.library.path || target.generation !== scopeContextGeneration
        || target.page !== document.body.dataset.page || Search.isBusy()) return false;
    if (target.topic) {
      try {
        const current = Warehouse.getScopeContext();
        return current.id === target.topic.id && current.generation === target.topic.generation;
      } catch { return false; }
    }
    return document.body.dataset.topic !== 'true';
  }

  async function applySessionScope(config, target, shouldApply = () => true, snapshot = null, persist = !snapshot) {
    const operation = ++scopeOperation;
    applyingScope = operation;
    try {
      // 未写明的字段沿用当前会话（尤其是实时跟随开关）。
      const current = Config.get();
      const next = { scopeMode: current.scopeMode, scopeFollow: current.scopeFollow, scopeFolderIds: current.scopeFolderIds,
        scopeExcludeFolderIds: current.scopeExcludeFolderIds, ...config };
      if (next.scopeMode === 'selected') { next.scopeMode = 'all'; next.scopeFollow = true; }
      const { scope, followed, followKey } = snapshot || await SearchRecipe.scopeFromConfig(next);
      const resolved = await SearchRecipe.resolveScope(scope, { mode: 'all' });
      if (operation !== scopeOperation || !shouldApply()) return false;
      if (!isScopeContextCurrent(target)) throw new Error('页面或素材库已切换，请重新选择范围');
      Config.setScope({ ...next, scopeLibrary: target.library });
      if (persist) saveScopeChoice(target.library);
      rememberFollowed(followed, followKey);
      Search.setScopeFilter(resolved.paths, target.library, persist);
      updateScopeButton();
      return true;
    } finally {
      if (applyingScope === operation) applyingScope = null;
    }
  }

  function renderFolderRows(rows, container) {
    const scrollTop = container.scrollTop;
    container.innerHTML = '';
    rows.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'folder-row';
      row.dataset.folderId = r.id;
      if (scopeLocatedIds.has(r.id)) row.classList.add('located');
      row.style.paddingLeft = `${r.depth * 18}px`;

      if (r.hasChildren) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'folder-toggle';
        toggle.textContent = r.expanded ? '▾' : '▸';
        toggle.setAttribute('aria-expanded', String(r.expanded));
        toggle.setAttribute('aria-label', `${r.expanded ? '收起' : '展开'} ${r.name}`);
        toggle.addEventListener('click', () => {
          if (r.expanded) scopeDialogExpanded.delete(r.id);
          else scopeDialogExpanded.add(r.id);
          saveScopeExpanded();
          renderFolderTree(container);
        });
        row.appendChild(toggle);
      } else {
        const spacer = document.createElement('span');
        spacer.className = 'folder-toggle-spacer';
        row.appendChild(spacer);
      }

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = scopeDialogChecked.has(r.id);
      cb.addEventListener('change', () => {
        if (cb.checked) {
          scopeDialogChecked.add(r.id);
          if (typeof EditProjects !== 'undefined') EditProjects.folderClick(r.id);
        }
        else scopeDialogChecked.delete(r.id);
        // 排除模式保留；其他模式勾选后切到指定文件夹。
        if (!document.querySelector('input[name="scope-mode"][value="exclude"]').checked) {
          document.querySelector('input[name="scope-mode"][value="custom"]').checked = true;
        }
      });
      const name = document.createElement('span');
      name.className = 'folder-name';
      name.textContent = r.name + (r.childCount ? `（${r.childCount} 个子文件夹）` : '');
      name.title = r.name;
      row.appendChild(cb);
      row.appendChild(name);
      container.appendChild(row);
    });
    container.scrollTop = scrollTop;
  }

  function renderFolderTree(container) {
    const rows = ScopeFolderTree.flattenVisible(scopeFolderRoots, scopeDialogExpanded);
    renderFolderRows(rows, container);
  }

  async function openScopeDialog() {
    if (Search.isBusy()) return;
    resetScopeIfLibraryChanged();
    const target = scopeDialogTarget = scopeContext();
    const cfg = Config.get();
    scopeDialogChecked = new Set(cfg.scopeFolderIds || []);
    scopeDialogExpanded = loadScopeExpanded();
    scopeFolderRoots = [];
    scopeLocatedIds = new Set();
    document.querySelectorAll('input[name="scope-mode"]').forEach((r) => {
      r.checked = r.value === (['custom', 'exclude'].includes(cfg.scopeMode) ? cfg.scopeMode : 'all');
    });
    const tree = $('folder-tree');
    document.getElementById('folder-suggestions')?.replaceChildren();
    tree.innerHTML = '<p class="hint">读取文件夹列表…</p>';
    $('btn-scope-add-selected').disabled = true;
    $('scope-dialog').showModal();
    const exclusions = cfg.scopeExcludeFolderIds.length
      ? `当前指定范围内另排除了 ${cfg.scopeExcludeFolderIds.length} 个文件夹；点击应用将以本次选择替换完整范围。` : '';
    $('scope-extra-exclusions').textContent = (Search.hasInspirationScope()
      ? '本批灵感当前显示全部候选。下方是项目范围，点击应用后也会筛选本批镜头。' : '') + exclusions;
    try {
      const roots = await Bridge.getFolderTree();
      if (!$('scope-dialog').open || target !== scopeDialogTarget || !isScopeContextCurrent(target)) return;
      scopeFolderRoots = roots;
      if (typeof EditProjects !== 'undefined') EditProjects.folderSuggestions(roots, id => {
        scopeDialogChecked.add(id);
        ScopeFolderTree.revealFolders(roots,[id],scopeDialogExpanded);
        if (!document.querySelector('input[name="scope-mode"][value="exclude"]').checked)
          document.querySelector('input[name="scope-mode"][value="custom"]').checked=true;
        renderFolderTree(tree);
        centerFolderRow(tree,id);
      });
      const rows = ScopeFolderTree.flattenVisible(roots, scopeDialogExpanded);
      console.log(`[Scope] 顶层 ${roots.length} 个，初始显示 ${rows.length} 个文件夹`);
      if (rows.length === 0) {
        // 可见行为空说明返回结构完全对不上，把原始结构的关键信息亮出来便于排查
        const sample = roots.length ? Object.keys(roots[0]).join(', ') : '(空列表)';
        tree.innerHTML = `<p class="hint">没有读取到文件夹。原始返回 ${roots.length} 项，`
          + `首项字段: ${esc(sample)}</p>`;
        return;
      }
      renderFolderTree(tree);
      $('btn-scope-add-selected').disabled = false;
    } catch (e) {
      console.error('[Scope] 读取文件夹树失败', e);
      tree.innerHTML = `<p class="hint" style="color:var(--danger-text)">读取文件夹失败：${esc(e.message)}</p>`;
    }
  }

  async function addSelectedScopeFolders() {
    const target = scopeDialogTarget;
    if (!$('scope-dialog').open || !target || !isScopeContextCurrent(target)) return;
    const button = $('btn-scope-add-selected');
    button.disabled = true;
    try {
      const folders = await eagle.folder.getSelected();
      if (!$('scope-dialog').open || scopeDialogTarget !== target || !isScopeContextCurrent(target)) return;
      if (!folders?.length) throw new Error('请先在 Eagle 中选中要加入的文件夹');
      const selectedIds = folders.map((folder) => folder.id);
      const ids = ScopeFolderTree.revealFolders(scopeFolderRoots, selectedIds, scopeDialogExpanded);
      if (ids.length !== new Set(selectedIds).size) throw new Error('选中的文件夹不在当前文件夹列表中，请重新打开搜索范围');
      ids.forEach((id) => scopeDialogChecked.add(id));
      scopeLocatedIds = new Set(ids);
      // 与手动勾选一致：排除模式保留，其他模式切到指定文件夹。
      if (!document.querySelector('input[name="scope-mode"][value="exclude"]').checked) {
        document.querySelector('input[name="scope-mode"][value="custom"]').checked = true;
      }
      saveScopeExpanded();
      const tree = $('folder-tree');
      renderFolderTree(tree);
      centerFolderRow(tree, ids[0]);
      toast(`已勾选 ${ids.length} 个 Eagle 当前选中文件夹，点击“应用”后生效`);
    } catch (error) {
      if ($('scope-dialog').open && scopeDialogTarget === target && isScopeContextCurrent(target)) toast(error.message, true);
    } finally {
      if ($('scope-dialog').open && scopeDialogTarget === target) button.disabled = false;
    }
  }

  /* 把文件夹树滚动到让指定行位于可视区中间 */
  function centerFolderRow(container, id) {
    const row = container.querySelector?.(`.folder-row[data-folder-id="${CSS.escape(id)}"]`);
    if (!row) return;
    const offset = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    container.scrollTop = Math.max(0, offset - (container.clientHeight - row.offsetHeight) / 2);
  }

  async function applyScopeDialog() {
    const mode = document.querySelector('input[name="scope-mode"]:checked')?.value || 'all';
    const ids = ['custom', 'exclude'].includes(mode) ? [...scopeDialogChecked] : [];
    if (['custom', 'exclude'].includes(mode) && ids.length === 0) {
      toast('请先在列表中勾选至少一个文件夹', true);
      return;
    }
    const target = scopeDialogTarget;
    const shouldApply = () => $('scope-dialog').open && scopeDialogTarget === target;
    $('btn-scope-apply').disabled = true;
    try {
      // 选了具体的固定范围即关闭实时跟随，否则跟随会覆盖它；选整个库则保留跟随开关。
      const stopFollow = mode !== 'all' && Config.get().scopeFollow;
      const applied = await applySessionScope({ scopeMode: mode, scopeFolderIds: ids, scopeExcludeFolderIds: [],
        ...(stopFollow ? { scopeFollow: false } : {}) }, target, shouldApply);
      if (!applied || !shouldApply()) return;
      $('scope-dialog').close();
      updateScopeButton();
      if (stopFollow) toast('已使用固定范围，并关闭“实时跟随 Eagle 选中文件夹”');
    } catch (error) { toast(error.message, true); }
    finally { $('btn-scope-apply').disabled = false; }
  }

  /* 按当前范围设置返回路径集合；整库返回 null（不过滤） */
  async function resolveSearchScope() {
    resetScopeIfLibraryChanged();
    const operation = scopeOperation;
    const target = scopeContext();
    const wide = typeof EditProjects !== 'undefined' && EditProjects.consumeWide();
    const context = await SearchRecipe.currentContext(wide);
    if (operation !== scopeOperation || !isScopeContextCurrent(target)) throw new Error('搜索范围或页面已改变，请重新搜索');
    Search.setScopeFilter(context.scopePaths, context.library, false);
    rememberFollowed(context.followed, context.followKey);
    updateScopeButton();
    $('time-warning').textContent = context.missingDates
      ? `${context.missingDates} 个素材缺少导入时间，已排除` : '';
    return context;
  }
  return { updateScopeButton, resetSearchScope, pollFollowedFolders, setScopeFollow, resetScopeIfLibraryChanged,
    scopeContext, isScopeContextCurrent, applySessionScope, openScopeDialog, addSelectedScopeFolders, applyScopeDialog, resolveSearchScope,
    get operation() { return scopeOperation; }, pollInterval: FOLLOW_POLL_MS,
    invalidateContext() { scopeContextGeneration += 1; } };
}
