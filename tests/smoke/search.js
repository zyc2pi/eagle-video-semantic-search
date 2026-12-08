const assert = require('assert');
const os = require('os');
const path = require('path');
const { revealControl, selectPreviewLayout } = require('./helpers');
const { runRemovalSmoke } = require('./topics');

async function runAesthetics(page, errors) {
  await page.evaluate(() => {
    Api.scoreAesthetics = async (clips) => ({ ok: true, data: { success: true,
      results: clips.map((clip) => ({ ...clip, aesthetic_score: 78.5, aesthetic_details: { 光影: 82 } })) } });
  });
  await page.fill('#query', '美学评分');
  await page.click('#btn-search');
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-aesthetics');
  await page.click('#btn-aesthetics');
  await page.waitForFunction(() => Search.getRawMatches().filter((m) => m.aesthetic_score === 78.5).length === 1);
  assert((await page.locator('.badge-aesthetic').first().getAttribute('title')).includes('光影'));
  await revealControl(page, '#view-sort');
  await page.selectOption('#view-sort', 'aesthetic');
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches()[0].aesthetic_score), 78.5);
  await revealControl(page, '#result-aesthetic-min');
  await page.fill('#result-aesthetic-min', '80');
  await page.locator('#result-aesthetic-min').blur();
  await page.waitForFunction(() => Search.getAllMatches().length === Search.getRawMatches().length - 1);
  await page.fill('#result-aesthetic-min', '');
  await page.locator('#result-aesthetic-min').blur();
  await revealControl(page, '#btn-save-results');
  await page.click('#btn-save-results');
  await page.fill('#entry-name', '已评美学分');
  await page.click('#entry-submit');
  await page.waitForFunction(() => document.body.dataset.topic === 'true');
  assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path)
    .list().entries.find((e) => e.name === '已评美学分').matches[0].aesthetic_score), 78.5);
  assert.deepStrictEqual(errors, []);
  console.log('selected scoring, badges, sorting, minimum score and topic persistence passed');
}

async function runExtensions(page, errors) {
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (url, init) => {
      if (url.endsWith('/analyze_shot')) return { ok: true, status: 200, json: async () => ({ success: true,
        motion: { label: '固定镜头', direction: '静止', confidence: 0.8 }, scale: { label: '特写', confidence: 0.9 },
        tags: ['运镜:固定镜头', '景别:特写'], notes: [] }) };
      const response = await original(url, init);
      const data = await response.json();
      if (url.includes('/index/contents')) data.success = true;
      if (url.endsWith('/health')) data.capabilities.continuation_review = true;
      if (url.includes('/search')) data.matches = data.matches.map((match, index) => ({ ...match,
        matched_queries: Array.from({ length: index % 3 + 1 }, (_, i) => ({ id: String(i), text: `查询${i}`, similarity: 20 })) }));
      if (url.endsWith('/search_visual') && JSON.parse(init.body).continuation_review) {
        data.matches.forEach((match, index) => { match.continuation_rank = data.matches.length - index; match.continuation_similarity = index; });
        data.continuation_review = { requested: 20, succeeded: 20, failed: 0 };
      }
      return { ...response, json: async () => data };
    };
  });
  await page.locator('#query').fill('扩展功能');
  await page.locator('#btn-search').click();
  await page.waitForFunction(() => Search.getRawMatches().length > 0 && !Search.isBusy());
  const baseline = await page.evaluate(() => Search.getRawMatches().length);
  await revealControl(page, '#result-video-limit');
  await page.selectOption('#result-video-limit', '1');
  await page.waitForFunction(() => Search.getAllMatches().length === 2);
  await revealControl(page, '#btn-save-results');
  await page.locator('#btn-save-results').click();
  await page.locator('#entry-name').fill('扩展功能主题');
  await page.locator('#entry-submit').click();
  await page.waitForFunction(() => !document.getElementById('warehouse-editor').open);
  await page.locator('#topic-search').click();
  await revealControl(page, '#result-video-limit');
  await page.selectOption('#result-video-limit', '0');
  await page.locator('#result-query-hits').fill('3');
  await page.locator('#result-query-hits').blur();
  await page.waitForFunction(() => Search.getAllMatches().every((match) => match.matched_queries.length >= 3));
  assert((await page.evaluate(() => Search.getAllMatches().length)) < baseline);
  await page.locator('#result-filter-clear').click();
  await page.selectOption('#result-membership', 'uncollected');
  await page.waitForFunction((expected) => Search.getArchiveFilter().membership === 'uncollected' && Search.getAllMatches().length === expected, baseline - 2);
  await page.selectOption('#result-membership', 'collected');
  await page.waitForFunction(() => Search.getArchiveFilter().membership === 'collected' && Search.getAllMatches().length === 2);
  await page.selectOption('#result-membership', 'all');
  await page.waitForFunction((expected) => Search.getAllMatches().length === expected, baseline);
  await page.locator('#result-filter-menu summary').click();
  await page.locator('#results .card').first().click();
  await revealControl(page, '#btn-selection-similar');
  await page.locator('#btn-selection-similar').click();
  await page.waitForFunction(() => !Search.isBusy() && Search.getRecipe()?.kind === 'feedback');
  await revealControl(page, '#btn-feedback-manage');
  await page.locator('#btn-feedback-manage').click();
  await page.locator('.feedback-examples').waitFor();
  await page.getByRole('spinbutton', { name: '负例排除力度' }).fill('0.8');
  await page.getByRole('button', { name: '应用并重新搜索' }).click();
  await page.waitForFunction(() => !Search.isBusy() && Search.getRecipe()?.payload.feedback.negativeWeight === 0.8);
  await page.evaluate(() => {
    const matches = Search.getRawMatches();
    matches[0] = { ...matches[0], sequence: [{ query: '开门', original_start_frame: 10, original_end_frame: 30, similarity: 20 }] };
    Search.replaceResults(matches);
    Search.openPreviewByKey(ArchiveStore.sceneKey(matches[0]));
  });
  assert.strictEqual(await page.locator('#preview-sequence button').count(), 1);
  await page.locator('#preview-sequence button').click();
  await page.locator('#preview-more-menu summary').click();
  await page.locator('#btn-preview-analyze').click();
  await page.waitForFunction(() => document.getElementById('shot-analysis').textContent.includes('特写'));
  await page.getByRole('button', { name: '确认添加到素材标签' }).click();
  await page.locator('dialog[open] .dialog-actions .primary').click();
  await page.waitForFunction(() => document.getElementById('preview-tags').textContent.includes('景别:特写'));
  await page.locator('#continuation-menu summary').click();
  await page.locator('#continuation-mode-start').check();
  await page.locator('#continuation-menu summary').click();
  await page.locator('#btn-frame-continue').click();
  await page.waitForFunction(() => !Search.isBusy() && Search.getRecipe()?.payload.continuation === 'start');
  await page.locator('#btn-continuation-review').click();
  await page.waitForFunction(() => !Search.isBusy() && Search.getRecipe()?.payload.continuation_review);
  assert.strictEqual(await page.evaluate(() => Search.getView().sortBy), 'continuation');
  await page.locator('#btn-settings').click();
  await page.locator('#tab-tools').click();
  await page.locator('#btn-index-coverage').click();
  await page.waitForFunction(() => {
    const summary = document.querySelector('.coverage-list')?.previousElementSibling;
    return summary && !summary.textContent.includes('正在');
  });
  assert((await page.locator('.coverage-list').evaluate((list) => list.previousElementSibling.textContent)).includes('已索引 3'),
    await page.locator('.coverage-list').evaluate((list) => list.previousElementSibling.textContent));
  await page.getByRole('combobox', { name: '覆盖状态' }).selectOption('indexed');
  await page.waitForFunction(() => document.querySelectorAll('.coverage-row').length === 3);
  assert.deepStrictEqual(errors, []);
  console.log('extensions: local filters, feedback manager, sequence steps, shot analysis, head reference/review and index coverage passed');
}

async function runFilters(page, errors) {
  assert.strictEqual(await page.locator('.search-options').count(), 0);
  assert(await page.locator('#result-filter-menu summary').isVisible(), '未搜索时也能设置范围');
  await revealControl(page, '#search-time');
  assert(await page.locator('#threshold').isVisible());
  assert(await page.locator('#btn-scope').isVisible());
  assert(await page.locator('#topic-scene-query').isVisible());
  await page.locator('#query').fill('统一筛选');
  await page.locator('#btn-search').click();
  await page.waitForFunction(() => Search.getRawMatches().length > 0 && !Search.isBusy());
  await revealControl(page, '#btn-save-results');
  await page.locator('#btn-save-results').click();
  await page.locator('#entry-name').fill('统一筛选主题');
  await page.locator('#entry-submit').click();
  await page.waitForFunction(() => !document.getElementById('warehouse-editor').open);
  const baseline = await page.evaluate(() => ({ files: JSON.stringify([...window.__files]),
    requests: window.__requests.length, count: Search.getAllMatches().length, config: JSON.stringify(Config.get()) }));
  await revealControl(page, '#topic-filter-threshold');
  assert(!(await page.locator('#new-search-filter').isVisible()));
  assert(await page.locator('#topic-time-filter select').isVisible());
  await page.locator('#topic-filter-threshold').fill('21');
  await page.locator('#topic-filter-threshold').blur();
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 0);
  assert(await page.locator('#result-filter-menu summary').isVisible(), '筛空仍可恢复');
  await page.locator('#topic-filter-threshold').fill('20');
  await page.locator('#topic-filter-threshold').blur();
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), baseline.count);
  await page.locator('#topic-filter-scope').click();
  await page.locator('input[name="scope-mode"][value="exclude"]').check();
  await page.locator('#folder-tree input[type=checkbox]').check();
  await page.locator('#btn-scope-apply').click();
  await page.waitForFunction(() => !document.getElementById('scope-dialog').open);
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 0, '排除父文件夹即时筛选已有片段');
  await revealControl(page, '#result-tags');
  await page.locator('#result-tags').fill('原标签');
  await page.waitForFunction(() => Search.getArchiveFilter().tags === '原标签');
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 0, '组合条件保留范围');
  await page.locator('#topic-back').click();
  await page.locator('.warehouse-card-open').click();
  await revealControl(page, '#topic-filter-threshold');
  assert.strictEqual(await page.locator('#topic-filter-threshold').inputValue(), '20');
  assert((await page.locator('#topic-filter-scope').textContent()).includes('排除 1'));
  await page.locator('#result-filter-clear').click();
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), baseline.count);
  await page.locator('#topic-time-filter select').selectOption('6');
  assert(await page.evaluate((count) => Search.getAllMatches().length < count, baseline.count));
  await page.locator('#result-filter-clear').click();
  assert.strictEqual(await page.locator('#topic-time-filter select').inputValue(), 'all');
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), baseline.count);
  for (const width of [1100, 360]) {
    await page.setViewportSize({ width, height: 720 });
    await revealControl(page, '#topic-filter-threshold');
    const box = await page.locator('#result-filter-menu .menu-content').boundingBox();
    assert(box.x >= 0 && box.x + box.width <= width, '筛选菜单不能超出窗口');
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-unified-filter-${width}.png`) });
  }
  assert.strictEqual(await page.evaluate(() => JSON.stringify([...window.__files])), baseline.files, '本地筛选不改写主题');
  assert.strictEqual(await page.evaluate(() => window.__requests.length), baseline.requests, '本地筛选不发搜索');
  assert.strictEqual(await page.evaluate(() => JSON.stringify(Config.get())), baseline.config, '主题筛选不污染新搜索配置');
  await page.locator('#topic-search').click();
  await revealControl(page, '#search-time');
  assert(await page.locator('#threshold').isVisible());
  assert(!(await page.locator('#topic-result-filter').isVisible()));
  assert.strictEqual(await page.locator('#result-tags').inputValue(), '');
  assert.deepStrictEqual(errors, []);
  console.log('unified search/topic filters, local scope and threshold, restore and narrow layout passed');
}

async function runResultSelection(page, errors) {
  await page.locator('#query').fill('星空');
  await page.locator('#btn-search').click();
  await page.waitForFunction(() => Search.getRawMatches().length > 60 && !Search.isBusy());
  await page.locator('#results .card').nth(1).click();
  await page.locator('#results .card').nth(2).click();
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 1, '普通左键替换选择');
  await page.locator('#results .card').nth(5).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 4);
  assert.strictEqual(await page.locator('#results .pick:checked').count(), 4);
  assert.strictEqual(await page.evaluate(() => Search.getActiveMatch()), null, 'Shift 选择不打开预览');
  await page.locator('#results .card').nth(0).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 6, '反向范围保留已有勾选');
  await page.locator('#results .card').nth(2).click({ modifiers: ['Control'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 5, 'Ctrl 取消单项');
  await page.locator('#results .card').nth(2).click({ modifiers: ['Control'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 6, 'Ctrl 追加单项');
  await page.locator('#results .card').nth(2).click({ button: 'right' });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 6, '右键已选片段保留多选');
  assert.deepStrictEqual(await page.locator('.result-context-menu button:visible').allTextContents(),
    ['评估美学分', '添加到主题', '找更像所选的', '取消全部选择', '添加标签', '添加到新文件夹', '导出为时间线（PR / 达芬奇）', '排除此素材所在的最小子文件夹']);
  await page.locator('#btn-selection-tag').click();
  assert((await page.locator('#organize-summary').textContent()).includes('1 个素材'), '菜单复用原有整理处理');
  await page.locator('#organize-cancel').click();
  await page.locator('#results .card').nth(7).click({ button: 'right' });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 1, '右键未选片段先单选');
  await page.keyboard.press('Escape');
  // 菜单在 details 的 toggle 事件里复位，等待该事件完成。
  await page.waitForFunction(() => !document.querySelector('.result-context-menu'));
  await page.evaluate(() => document.getElementById('results').dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1098, clientY: 718 })));
  const menuBox = await page.locator('.result-context-menu').boundingBox();
  assert(menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 1100 && menuBox.y + menuBox.height <= 720,
    JSON.stringify(menuBox));
  await page.locator('#btn-clear-selection').click();
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null);
  await page.evaluate(() => Search.clearSelection());
  await page.locator('#results .pick').nth(1).check();
  await page.locator('#results .pick').nth(4).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 4, '复选框支持范围选择');
  await page.evaluate(() => Search.clearSelection());
  await page.locator('#results .card').nth(3).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 1, '清空后不沿用旧起点');
  await page.evaluate(() => Search.clearSelection());
  await page.locator('#results .card').nth(0).click();
  await page.evaluate(() => { const results = document.getElementById('results'); results.scrollTop = results.scrollHeight; });
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length > 60);
  await page.locator('#results .card').nth(65).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 66, '范围跨越加载批次');
  await page.evaluate(() => { Search.clearSelection(); Search.setView({ sortBy: 'name', grouped: true }); });
  await page.locator('#results .card').nth(0).click();
  await page.locator('#results .card').nth(4).click({ modifiers: ['Shift'] });
  assert(await page.evaluate(() => {
    const expected = Search.getAllMatches().slice(0, 5).map(ArchiveStore.sceneKey).sort();
    return JSON.stringify(Search.getSelectedMatches().map(ArchiveStore.sceneKey).sort()) === JSON.stringify(expected);
  }), '范围使用当前分组排序后的顺序');
  await page.evaluate(() => Search.setArchiveFilter({ query: '素材B' }));
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null, '筛选清除隐藏选择');
  await page.evaluate(() => { Search.setArchiveFilter({}); Search.setView({ sortBy: 'sim', grouped: false }); });
  await page.locator('#results .card').nth(3).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 1, '视图改变重置范围起点');
  await page.locator('#results .card .name').first().dblclick();
  assert(await page.locator('#preview-panel').isVisible(), '双击打开预览');
  await page.locator('#results .card .name').nth(1).click({ modifiers: ['Control'] });
  const activeKey = await page.evaluate(() => ArchiveStore.sceneKey(Search.getActiveMatch()));
  await page.locator('#results .card .name').nth(2).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => ArchiveStore.sceneKey(Search.getActiveMatch())), activeKey, '多选不切换已打开的预览');
  await page.locator('#results .card').first().click({ button: 'right' });
  await page.keyboard.press('Escape');
  assert(await page.locator('#preview-panel').isVisible(), 'Escape 优先关闭右键菜单');
  await page.locator('#btn-close-preview').click();
  for (const layout of ['sidebar', 'top']) {
    await selectPreviewLayout(page, layout);
    await page.setViewportSize({ width: 360, height: 600 });
    await page.evaluate(() => document.getElementById('results').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 358, clientY: 598 })));
    const box = await page.locator('.result-context-menu').boundingBox();
    assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 360 && box.y + box.height <= 600, `${layout} 窄窗菜单不越界`);
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-result-selection-${layout}.png`) });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1100, height: 720 });
  }
  await selectPreviewLayout(page, 'sidebar');
  await page.evaluate(() => Search.clearSelection());
  await runRemovalSmoke(page);
  assert.deepStrictEqual(errors, []);
  console.log('result left/Ctrl/Shift selection, context actions and topic removal smoke passed');
}

async function runFileDedup(page) {
  await page.evaluate(async () => {
    const sample = (file, id, start, similarity) => ({ video_path: 'D:/fixture/' + file + '.mp4', video_name: file,
      eagleItemId: id, start_frame: start, end_frame: start + 24, fps: 25, similarity });
    FileDedup.prepareFileHashes = () => new Promise((resolve) => { window.finishHashes = () =>
      resolve(new Map(['a', 'b'].map((name) => [Bridge.normalizePath('D:/fixture/' + name + '.mp4'), 'same']))); });
    await Search.loadResults([sample('a', 'a', 0, 98), sample('b', 'b', 0, 95),
      sample('c', 'c', 50, 90)], '异步副本', null, null, [], { mode: 'all' }, { dedupFiles: true });
    window.keptCard = document.querySelector('[data-result-index="2"]');
  });
  assert.strictEqual(await page.locator('#results .card').count(), 3);
  await page.locator('#results .card').nth(2).locator('.name').dblclick();
  await page.evaluate(() => window.finishHashes());
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length === 2);
  assert(await page.evaluate(() => window.keptCard === document.querySelector('[data-result-index="2"]')
    && Search.getActiveMatch()?.eagleItemId === 'c' && Search.getSelectedMatches()?.[0]?.eagleItemId === 'c'));
  await page.locator('#results .card').first().locator('.name').dblclick();
  await page.locator('#results .card').nth(1).locator('.name').dblclick();
  assert.strictEqual(await page.evaluate(() => Search.getActiveMatch().eagleItemId), 'c');
  console.log('asynchronous copy collapse preserves visible cards, selection and preview navigation');
}

module.exports = { runFileDedup, runAesthetics, runExtensions, runFilters, runResultSelection };
