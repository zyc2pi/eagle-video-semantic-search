const assert = require('assert');

async function runProjectTools(page) {
  await page.evaluate(() => EditProjects.createProject('作品甲'));
  await page.waitForFunction(() => document.body.dataset.page === 'project' && document.getElementById('project-page-title').textContent === '作品甲');
  await page.locator('#project-search-input').fill('雨夜');
  await page.locator('#project-search-form button[type="submit"]').click();
  await page.waitForFunction(() => !Search.isBusy() && Search.getAllMatches().length > 0);
  // 搜索完成后自动写入项目搜索缓存并出现在侧边栏项目树下
  await page.waitForFunction(() => !!document.querySelector('.library-search-cache-row'));
  const beforeColor = await page.evaluate(async () => {
    const matches = Search.getAllMatches();
    const image = document.createElement('canvas');
    image.width = 60;
    image.height = 40;
    const ctx = image.getContext('2d');
    ctx.fillStyle = '#333333';
    ctx.fillRect(0, 0, 60, 40);
    ctx.fillStyle = '#e20066';
    ctx.fillRect(0, 0, 15, 40);
    const img = new Image();
    img.src = image.toDataURL();
    await img.decode();
    ShotTools.cacheThumbnail(img, matches[2]);
    return matches.length;
  });
  assert.strictEqual(await page.locator('#results .card .shot-swatches').count(), 0);
  await page.locator('#color-menu summary').click();
  await page.locator('#color-presets [data-color="#386AC3"]').click();
  await page.waitForFunction(() => Search.getAllMatches().length === 0);
  await page.locator('#color-plane').click({ position: { x: 40, y: 50 } });
  assert.notStrictEqual(await page.locator('#scene-color').inputValue(), '#386AC3');
  await page.locator('#color-hue').press('ArrowUp');
  await page.locator('#scene-color').fill('e20066');
  await page.locator('#scene-color').press('Enter');
  await page.waitForFunction(() => Search.getAllMatches().length === 1);
  assert.strictEqual(await page.locator('#scene-color').inputValue(), '#E20066');
  await page.locator('.library-search-cache-row .library-cache-dot').waitFor();
  await page.evaluate(async () => {
    const p = EditProjects.current();
    await EditProjects.openSearchCache(p.id, p.searches[0].id);
  });
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 1);
  await page.locator('#color-clear').click();
  await page.waitForFunction(n => Search.getAllMatches().length === n, beforeColor);
  assert.strictEqual(await page.locator('.library-search-cache-row .library-cache-dot').count(), 0);
  await page.locator('#color-menu summary').press('Escape');
  const result = await page.evaluate(async () => {
    const [ref, bad] = Search.getAllMatches();
    const results = document.getElementById('results');
    results.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 100, cancelable: true }));
    const storageKey = [...window.__files.keys()].find((file) => /\/projects\/[a-f0-9]+\.json$/.test(file));
    const beforeSignals = window.__files.get(storageKey);
    for (let i = 0; i < 5; i++) EditProjects.signal(ref, 'preview');
    for (let i = 0; i < 3; i++) EditProjects.signal(ref, 'drag');
    const deferred = window.__files.get(storageKey) === beforeSignals;
    for (let i = 0; i < 100 && window.__files.get(storageKey) === beforeSignals; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const persistedDrag = JSON.parse(window.__files.get(storageKey)).projects[0].signals[ArchiveStore.sceneKey(ref)]?.drag;
    EditProjects.signal(bad, 'reference');
    EditProjects.scored([{ match: bad }], { matches: [{ ...bad, manualScore: { value: 3 } }] });
    const project = JSON.parse(window.__files.get(storageKey)).projects[0];
    return {
      deferred, persistedDrag,
      resized: results.classList.contains('user-sized'),
      history: project.queries,
      counts: project.signals[ArchiveStore.sceneKey(ref)],
      score: project.signals[ArchiveStore.sceneKey(bad)].score,
      bad: ArchiveStore.sceneKey(bad),
    };
  });
  assert.ok(result.deferred);
  assert.strictEqual(result.persistedDrag, 3);
  assert.ok(result.resized);
  assert.deepStrictEqual(result.history, ['雨夜']);
  assert.strictEqual(result.counts.preview, 5);
  assert.strictEqual(result.counts.drag, 3);
  assert.strictEqual(result.score, 3);
  // 点击侧边栏项目进入项目页，检查参考池与搜索缓存，并切换到灵感 Tab 抽一批
  await page.locator('.library-project-row').first().click();
  await page.waitForFunction(() => document.body.dataset.page === 'project');
  await page.locator('[data-project-tab="pool"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#project-pool-grid .project-pool-card').length >= 1);
  const pool = await page.evaluate(async () => {
    const [rec] = EditProjects.getReferencePool();
    const match = Search.getAllMatches().find((m) => ArchiveStore.sceneKey(m) === rec.key);
    EditProjects.signal({ ...match, fps: 60 }, 'reference');
    const exportMatches = TimelineExport.exportMatches;
    let exported;
    TimelineExport.exportMatches = (matches) => { exported = matches; };
    try { await EditProjects.exportProjectTimeline(null, 'pool'); }
    finally { TimelineExport.exportMatches = exportMatches; }
    EditProjects.removeFromReferencePool(null, rec.key);
    EditProjects.signal(match, 'preview');
    const removed = !EditProjects.getReferencePool().length;
    EditProjects.signal(match, 'reference');
    return { fps: exported[0].fps, removed };
  });
  assert.deepStrictEqual(pool, { fps: 60, removed: true });
  await page.locator('#project-pool-similar').click();
  await page.waitForFunction(() => !Search.isBusy() && Search.getRecipe()?.kind === 'feedback');
  assert.ok(await page.evaluate(() => EditProjects.current().searches.some((rec) => rec.kind === 'feedback')));
  await page.locator('.library-project-row').first().click();
  await page.locator('[data-project-tab="inspiration"]').click();
  assert.strictEqual(await page.locator('#project-inspiration-count').inputValue(), '20');
  await page.locator('#project-draw').click();
  await page.waitForFunction(() => Search.getLastQuery().startsWith('项目灵感') && !Search.isBusy());
  assert.ok(
    await page.evaluate(
      (bad) =>
        Search.getAllMatches().length === 20 &&
        Search.getAllMatches().every((m) => ArchiveStore.sceneKey(m) !== bad),
      result.bad
    )
  );
  // 切换展示数量为 30 个并持久化到项目默认设置
  await page.locator('.library-project-row').first().click();
  await page.locator('[data-project-tab="inspiration"]').click();
  await page.locator('#project-inspiration-count').selectOption('30');
  await page.locator('#project-draw').click();
  await page.waitForFunction(() => Search.getLastQuery().startsWith('项目灵感') && !Search.isBusy() && Search.getAllMatches().length === 30);
  assert.strictEqual(await page.evaluate(() => EditProjects.current().defaults.inspirationCount), 30);
  // 恢复默认 20 个供后续用例使用
  await page.locator('.library-project-row').first().click();
  await page.locator('[data-project-tab="inspiration"]').click();
  await page.locator('#project-inspiration-count').selectOption('20');
  await page.locator('#project-draw').click();
  await page.waitForFunction(() => Search.getLastQuery().startsWith('项目灵感') && !Search.isBusy() && Search.getAllMatches().length === 20);
  await page.locator('#btn-save-results').click();
  await page.locator('#entry-name').fill('灵感选集');
  await page.locator('#entry-submit').click();
  await page.waitForFunction(() => Warehouse.getCurrentName() === '灵感选集');
  // 从侧边栏点击搜索缓存记录可直接秒开之前的「雨夜」搜索结果
  await page.locator('.library-search-cache-row').filter({ hasText: '雨夜' }).click();
  await page.waitForFunction(() => document.body.dataset.page === 'search' && Search.getLastQuery() === '雨夜' && Search.getAllMatches().length > 0);
  const refreshedCache = await page.evaluate(async () => {
    const p = EditProjects.current();
    const rec = p.searches.find((item) => item.query === '雨夜');
    EditProjects.renameSearch(p.id, rec.id, '保留的雨夜');
    const actual = Api.search;
    let request;
    Api.search = (...args) => {
      request = { query: args[0], model: args[4].modelName, paths: args[3] };
      return actual(...args);
    };
    try {
      Search.setScopeFilter(new Set(), eagle.library.path);
      const before = Search.getAllMatches().length;
      await EditProjects.refreshSearchCache(p.id, rec.id);
      return {
        request, expected: { query: rec.recipe.query, model: rec.recipe.config.modelName, paths: null },
        labels: p.searches.filter((item) => item.query === '雨夜').map((s) => s.label),
        id: EditProjects.activeSearchCacheId() === rec.id, restored: before === 0 && Search.getAllMatches().length > 0,
      };
    } finally {
      Api.search = actual;
      Search.setScopeFilter(null, eagle.library.path, false);
    }
  });
  assert.deepStrictEqual(refreshedCache.request, refreshedCache.expected);
  assert.deepStrictEqual(refreshedCache.labels, ['保留的雨夜']);
  assert.strictEqual(refreshedCache.id, true);
  assert.strictEqual(refreshedCache.restored, true);
  const persisted = await page.evaluate(async () => {
    const p = EditProjects.current();
    const pinned = p.searches.find((rec) => rec.query === '雨夜');
    EditProjects.togglePinSearch(p.id, pinned.id);
    const snapshotPath = [...window.__files.keys()].find((file) => file.endsWith('-cache/' + pinned.id + '.json'));
    const before = window.__files.get(snapshotPath);
    window.__writeFail = true;
    let failure;
    try { await EditProjects.refreshSearchCache(p.id, pinned.id); }
    catch (error) { failure = error.message; }
    finally { window.__writeFail = false; }
    const intact = before === window.__files.get(snapshotPath);
    for (let i = 0; i < 31; i++) {
      document.dispatchEvent(new CustomEvent('search-complete', { detail: {
        project: EditProjects.identity(), recipe: { ...pinned.recipe, query: '容量回归 ' + i },
      } }));
    }
    const library = eagle.library.path;
    eagle.library.path = 'D:/second.library';
    const separated = EditProjects.listProjects().length === 0;
    eagle.library.path = library;
    const loaded = EditProjects.current();
    const requests = window.__requests.length;
    await EditProjects.openSearchCache(loaded.id, pinned.id);
    const reopened = requests === window.__requests.length && Search.getAllMatches().length > 0;
    const snapshotCount = [...window.__files.keys()].filter((file) => file.startsWith(snapshotPath.slice(0, snapshotPath.lastIndexOf('/') + 1))).length;
    return { failure, intact, separated, reopened, snapshotCount, records: loaded.searches.length };
  });
  assert.deepStrictEqual(persisted, { failure: '模拟写盘失败', intact: true, separated: true, reopened: true, snapshotCount: 31, records: 31 });
  await page.evaluate(() => EditProjects.createProject('作品乙'));
  await page.waitForFunction(() => document.body.dataset.page === 'project' && document.getElementById('project-page-title').textContent === '作品乙');
  await page.locator('[data-project-tab="topics"]').click();
  await page.waitForFunction(
    () => document.querySelector('#project-source option')?.textContent === '灵感选集'
  );
  await page.locator('#project-copy').click();
  await page.waitForFunction(() =>
    document.querySelector('#project-topics .project-topic-name')?.textContent.includes('作品乙')
  );
  await page.locator('[data-project-tab="inspiration"]').click();
  const entries = await page.evaluate(() =>
    ArchiveStore.open(Config.pluginPath(), eagle.library.path)
      .list()
      .entries.map((t) => t.id)
  );
  assert.equal(new Set(entries).size, 2);
  await page.locator('#btn-archives').click();
  await page.waitForFunction(() => document.querySelectorAll('#warehouse-grid .warehouse-card').length === 2);
  await page.locator('.library-section-title').filter({ hasText: '公共主题库' }).waitFor();
  await page.locator('#library-tree .library-nav-row').filter({ has: page.getByText('未分类', { exact: true }) }).click();
  await page.waitForFunction(() => document.getElementById('warehouse-category').value === '');
  assert.strictEqual(await page.locator('#warehouse-grid .warehouse-card').count(), 0);
  await page.locator('.library-project-row').filter({ hasText: '作品乙' }).click();
  await page.locator('#project-page-scope').click();
  await page.locator('input[name="scope-mode"][value="exclude"]').check();
  await page.locator('#folder-tree [data-folder-id="parent"] input').check();
  await page.locator('#btn-scope-apply').click();
  await page.waitForFunction(() => !document.getElementById('scope-dialog').open);
  await page.locator('#project-search-input').fill('全库测试');
  await page.locator('#project-wide').click();
  assert.strictEqual(await page.locator('#project-wide').getAttribute('aria-pressed'), 'true');
  await page.locator('#project-search-form button[type="submit"]').click();
  await page.waitForFunction(() => !Search.isBusy() && Search.getLastQuery() === '全库测试');
  assert.strictEqual(await page.evaluate(() => Search.getRecipe().wholeLibraryOnce), true);
  assert.ok(await page.evaluate(() => Search.getAllMatches().length > 0));
  await page.locator('.library-project-row').filter({ hasText: '作品乙' }).click();
  assert.strictEqual(await page.locator('#project-wide').getAttribute('aria-pressed'), 'false');
  await page.locator('#project-page-scope').click();
  await page.locator('input[name="scope-mode"][value="all"]').check();
  await page.locator('#btn-scope-apply').click();
  await page.waitForFunction(() => !document.getElementById('scope-dialog').open);
  await page.locator('[data-project-tab="inspiration"]').click();
  const firstPool = await page.evaluate(async () => {
    // 所有范围外候选的语义分更高。两个池分别召回后，前十允许全部来自范围外。
    const data = window.__lastSearchMatches[0],
      first = window.__items[0],
      second = window.__items[1];
    const opts = Config.get();
    Config.setScope({ ...opts, scopeMode: 'custom', scopeFollow: false, scopeFolderIds: ['parent'] });
    const projectPaths = new Set([Bridge.normalizePath(first.filePath)]);
    Search.setScopeFilter(projectPaths, eagle.library.path);
    const realScope = SearchRecipe.resolveScope;
    SearchRecipe.resolveScope = async (...args) =>
      args[0]?.mode === 'folders'
        ? {
            paths: new Set([Bridge.normalizePath(first.filePath)]),
            scopePaths: new Set([Bridge.normalizePath(first.filePath)]),
          }
        : realScope(...args);
    const fetchMatches = async (paths) => {
      const outside = !paths.includes(Bridge.normalizePath(first.filePath)),
        item = outside ? second : first;
      return {
        ok: true,
        data: {
          success: true,
          matches: Array.from({ length: 100 }, (_, i) => ({
            ...data,
            video_path: item.filePath,
            original_start_frame: i * 150 + 5,
            start_frame: i * 150 + 5,
            original_end_frame: i * 150 + 55,
            end_frame: i * 150 + 55,
            similarity: (outside ? 100 : 40) - i * 0.1,
          })),
        },
      };
    };
    const feedback = Api.searchFeedback,
      search = Api.search;
    Api.searchFeedback = (ex, idx, paths) => fetchMatches(paths);
    Api.search = (q, idx, t, paths) => fetchMatches(paths);
    try {
      document.getElementById('project-draw').click();
      for (let i = 0; i < 200 && !Search.getLastQuery().startsWith('项目灵感'); i++)
        await new Promise((r) => setTimeout(r, 10));
      const inspiration = Search.captureState();
      const outside = Search.getAllMatches().filter((m) => m.video_path === second.filePath).length;
      const label = () => document.getElementById('btn-scope').textContent;
      const batchLabel = label();
      await Search.loadResults(inspiration.matches, '主题');
      const scopedTopic = Search.getAllMatches().length;
      const topicLabel = label();
      Search.restoreState(inspiration);
      const restored = Search.getAllMatches().length;
      document.getElementById('btn-scope').click();
      document.getElementById('btn-scope-apply').click();
      for (let i = 0; i < 100 && Search.hasInspirationScope(); i++)
        await new Promise((r) => setTimeout(r, 10));
      return { outside, batchLabel, scopedTopic, topicLabel, restored, manual: Search.getAllMatches().length };
    } finally {
      Api.searchFeedback = feedback;
      Api.search = search;
      SearchRecipe.resolveScope = realScope;
      Config.setScope(opts);
      Search.setScopeFilter(null, eagle.library.path);
    }
  });
  assert.deepStrictEqual(firstPool, { outside: 20, batchLabel: '本批灵感 · 全部候选',
    scopedTopic: 0, topicLabel: '指定 1 个文件夹', restored: 20, manual: 0 });
  const ranking = await page.evaluate(async () => {
    const current = await SearchRecipe.currentContext(),
      base = window.__lastSearchMatches[0];
    const data = Array.from({ length: 305 }, (_, i) => ({
      ...base,
      eagleItemId: 'a',
      start_frame: i * 100,
      end_frame: i * 100 + 40,
      original_start_frame: i * 100,
      original_end_frame: i * 100 + 40,
      similarity: 305 - i,
    }));
    await Search.loadResults(data, '运镜测试', null, { sortBy: 'sim', grouped: false, minDur: 0 });
    const known = new Set([0]),
      processed = [];
    const original = Api.motion;
    Api.motion = async (clips, compute) => {
      return {
        ok: true,
        data: {
          results: clips.map((c) => {
            if (compute) {
              known.add(c.start_frame);
              processed.push(c.start_frame);
            }
            if (!known.has(c.start_frame)) return null;
            const head = {
              kind: c.start_frame === 100 ? '拉' : '推',
              speed: c.start_frame === 200 ? '急' : '慢',
              power: '中',
            };
            return { head, tail: { ...head, kind: '推', speed: c.start_frame === 300 ? '慢' : '急' } };
          }),
        },
      };
    };
    document.getElementById('motion-batch').click();
    for (let i = 0; i < 200 && document.getElementById('motion-batch').textContent !== '继续分析运镜'; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const batchCount = processed.length;
    Search.openPreviewByKey(ArchiveStore.sceneKey(data[0]));
    document.getElementById('motion-connect').click();
    for (let i = 0; i < 100 && Search.getAllMatches().length === 305; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const cuts = Search.getAllMatches();
    Search.openPreviewByKey(ArchiveStore.sceneKey(data[3]));
    document.getElementById('motion-connect').click();
    for (let i = 0; i < 100 && Search.getAllMatches()[0]?.start_frame === 200; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const slowCuts = Search.getAllMatches();
    Api.motion = original;
    return {
      count: batchCount,
      first: cuts[0]?.start_frame,
      slow: cuts.some((m) => m.start_frame === 300),
      slowFirst: slowCuts[0]?.start_frame, fastKept: slowCuts.some((m) => m.start_frame === 200),
      pull: cuts.some((m) => m.start_frame === 100),
      library: !!current.library,
    };
  });
  assert.deepStrictEqual(ranking, { count: 300, first: 200, slow: true, slowFirst: 0, fastKept: true, pull: false, library: true });
  const edgeColor = await page.evaluate(() => {
    const canvas = document.getElementById('frame-color-canvas');
    const dialog = document.getElementById('frame-color-dialog');
    canvas.width = canvas.height = 32;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#d3277a';
    ctx.fillRect(0, 0, 1, 1);
    dialog.showModal();
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent('click', { clientX: rect.left - 1, clientY: rect.top - 1 }));
    return document.getElementById('scene-color').value;
  });
  assert.equal(edgeColor, '#D3277A');
  await page.evaluate(() => document.getElementById('frame-color-dialog').close());
  // 剪辑项目顶部默认置顶「全部」；项目范围限制导致空结果时显示「切换至全部」与「调整项目范围」两个选项
  const pinnedOrder = await page.evaluate(() => {
    const sec = document.querySelector('.library-projects-section');
    const items = [...sec.querySelectorAll(':scope > .library-project-all, :scope > .library-project-group')];
    return {
      firstIsAll: items[0]?.id === 'project-nav-all',
      allText: document.querySelector('#project-nav-all .library-nav-label')?.textContent?.trim(),
      hasActiveDot: !!document.querySelector('#project-nav-all .library-project-dot'),
    };
  });
  assert.deepStrictEqual(pinnedOrder, { firstIsAll: true, allText: '全部', hasActiveDot: false });
  await page.evaluate(async () => {
    const sample = window.__lastSearchMatches[0];
    await Search.loadResults(
      [{ ...sample, video_path: window.__items[1].filePath, video_name: window.__items[1].name, eagleItemId: window.__items[1].id }],
      '项目限制验证',
      null,
      { sortBy: 'sim', grouped: false, minDur: 0 }
    );
    const opts = Config.get();
    Config.setScope({ ...opts, scopeMode: 'custom', scopeFollow: false, scopeFolderIds: ['child'] });
    Search.setScopeFilter(new Set([Bridge.normalizePath(window.__items[0].filePath)]), eagle.library.path);
  });
  await page.locator('#empty-switch-all').waitFor();
  assert.deepStrictEqual(
    await page.locator('#empty-state .empty-state-actions button').allTextContents(),
    ['切换至全部', '调整项目范围']
  );
  // 叠加其他非项目筛选也无结果时，不误判为项目限制
  await page.evaluate(() => Search.setArchiveFilter({ ...Search.getArchiveFilter(), query: '不存在的视频名' }));
  assert.strictEqual(await page.locator('#empty-switch-all').count(), 0);
  await page.evaluate(() => Search.setArchiveFilter({ ...Search.getArchiveFilter(), query: '' }));
  await page.locator('#empty-adjust-scope').click();
  await page.waitForFunction(() => document.getElementById('scope-dialog').open);
  await page.locator('#btn-scope-cancel').click();
  await page.locator('#empty-switch-all').click();
  await page.waitForFunction(() => !EditProjects.current() && Search.getAllMatches().length === 1);
  assert.strictEqual(await page.evaluate(() => Config.get().scopeMode), 'all');
  assert.strictEqual(await page.locator('#project-context-bar').evaluate((el) => el.classList.contains('hidden')), true);
  assert.strictEqual(await page.locator('#project-nav-all .library-project-dot').count(), 1);
  // 从项目点击侧栏「全部」可直接退出项目并重置为不限文件夹
  await page.locator('.library-project-row').filter({ hasText: '作品乙' }).click();
  await page.waitForFunction(() => document.body.dataset.page === 'project');
  await page.locator('#project-nav-all').click();
  await page.waitForFunction(() => !EditProjects.current() && document.body.dataset.page === 'search');
  assert.strictEqual(await page.evaluate(() => Config.get().scopeMode), 'all');
  assert.strictEqual(await page.locator('#project-nav-all .library-project-dot').count(), 1);
  // 侧栏项目搜索缓存最多展示 5 条并提供「查看全部缓存」入口；项目页按类别聚合（文本/画面/接续/剪贴板）并支持筛选与折叠展开
  await page.evaluate(async () => {
    await EditProjects.createProject('缓存聚合验证', { openPage: false });
    const baseRecipe = {
      config: { modelName: 'fgclip2-base', threshold: 10 },
      scope: { mode: 'all' },
      time: { mode: 'all' },
      library: eagle.library.path,
    };
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
    const emit = (kind, query, payload = {}) => document.dispatchEvent(new CustomEvent('search-complete', {
      detail: { project: EditProjects.identity(), recipe: { ...baseRecipe, kind, query, payload } },
    }));
    emit('text', '正脸特写');
    emit('visual', '画面「799.mp4 · 0.46 秒 · 源帧 11」', { image_base64: tinyPng, source_video_path: window.__items[0].filePath, source_frame: 11 });
    emit('visual', '接续「799.mp4 · 0.5–1.5 秒」', { video_path: window.__items[0].filePath, start_frame: 12, end_frame: 36, continuation: 'end' });
    for (let i = 1; i <= 5; i++) {
      emit('visual', '剪贴板图片', { image_base64: tinyPng, clip_seq: i });
    }
  });
  const sidebarCap = await page.evaluate(() => {
    const p = EditProjects.current();
    const group = document.querySelector(`.library-project-group[data-project-id="${p.id}"]`);
    return {
      total: p.searches.length,
      visibleRows: group.querySelectorAll('.library-search-cache-row').length,
      moreText: group.querySelector('.library-project-cache-more .library-nav-label')?.textContent?.trim(),
    };
  });
  assert.deepStrictEqual(sidebarCap, { total: 8, visibleRows: 5, moreText: '查看全部缓存（+3）' });
  await page.locator('.library-project-cache-more').first().click();
  await page.waitForFunction(() => document.body.dataset.page === 'project' && document.getElementById('project-page-title').textContent === '缓存聚合验证');
  const groupedOverview = await page.evaluate(() => ({
    filters: [...document.querySelectorAll('#project-search-list .project-cache-filter-btn')].map((b) => b.dataset.cacheFilter),
    groups: [...document.querySelectorAll('#project-search-list .project-cache-group')].map((g) => g.dataset.cacheGroup),
    clipboardVisible: document.querySelectorAll('#project-search-list [data-cache-group="clipboard"] .project-cache-item').length,
    clipboardMore: document.querySelector('#project-search-list [data-cache-group="clipboard"] .project-cache-group-more')?.textContent?.trim(),
    clipboardThumbs: document.querySelectorAll('#project-search-list [data-cache-group="clipboard"] .project-cache-thumb').length,
    frameThumbs: document.querySelectorAll('#project-search-list [data-cache-group="frame"] .project-cache-thumb').length,
  }));
  assert.deepStrictEqual(groupedOverview, {
    filters: ['all', 'text', 'frame', 'continuation', 'clipboard'],
    groups: ['text', 'frame', 'continuation', 'clipboard'],
    clipboardVisible: 3,
    clipboardMore: '展开其余 2 条',
    clipboardThumbs: 3,
    frameThumbs: 1,
  });
  await page.locator('#project-search-list [data-cache-group="clipboard"] .project-cache-group-more').click();
  assert.strictEqual(await page.locator('#project-search-list [data-cache-group="clipboard"] .project-cache-item').count(), 5);
  assert.strictEqual(await page.locator('#project-search-list [data-cache-group="clipboard"] .project-cache-group-more').textContent(), '收起');
  await page.locator('#project-search-list [data-cache-filter="clipboard"]').click();
  assert.strictEqual(await page.locator('#project-search-list .project-cache-flat .project-cache-item').count(), 5);
  assert.strictEqual(await page.locator('#project-search-list .project-cache-group').count(), 0);
  await page.locator('#project-search-list [data-cache-filter="all"]').click();
  assert.strictEqual(await page.locator('#project-search-list .project-cache-group').count(), 4);
  console.log('项目创建与独立副本、行为阈值、低分排除、灵感保存、颜色面板筛选与缩放、全部置顶、侧栏缓存上限与类别聚合通过');
}
module.exports = { runProjectTools };
