const assert = require('assert');
const os = require('os');
const path = require('path');
const { ensureSearchResults, revealControl, closeCompactMenus } = require('./helpers');

async function runRemovalSmoke(page) {
  const warehouseQuery = await page.locator('#warehouse-query').inputValue();
  const fixture = await page.evaluate(async () => {
    window.__round = 0; window.__fail = false;
    const recipe = SearchRecipe.clone(Search.getRecipe());
    recipe.query = '人工整理测试'; recipe.scope = { mode: 'all' }; recipe.time = { mode: 'all' };
    const result = await Search.replay(recipe);
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.add({ name: '人工整理测试', recipe, view: { minDur: 0, sortBy: 'sim', grouped: false },
      matches: result.matches.filter((match) => match.eagleItemId === 'a').slice(0, 5) });
    const sibling = archive.add({ name: '人工整理对照', recipe, view: entry.view, matches: entry.matches });
    window.__removalFixture = entry;
    return { id: entry.id, siblingId: sibling.id, library: eagle.library.path, requests: window.__requests.length,
      items: JSON.stringify(window.__items) };
  });
  const persisted = () => page.evaluate((id) => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list()
    .entries.find((entry) => entry.id === id), fixture.id);
  const openTopic = async (name = '人工整理测试') => {
    await page.locator('#btn-archives').click();
    await page.locator('#warehouse-query').fill(name);
    const card = page.locator('.warehouse-card').filter({ has: page.locator('h2', { hasText: name }) }).first();
    await card.locator('.warehouse-card-open').click();
    await page.waitForFunction(() => !Search.isBusy() && document.body.dataset.page === 'search');
  };
  await openTopic();
  assert(await page.locator('#btn-topic-remove').isDisabled());
  await revealControl(page, '#view-sort');
  await page.locator('#view-sort').selectOption('name');
  await revealControl(page, '#view-grouped');
  await page.locator('#view-grouped').check();
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(0).check();
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(1).check();
  const original = await persisted();
  await page.evaluate(() => { window.__writeFail = true; });
  await revealControl(page, '#btn-topic-remove');
  await page.locator('#btn-topic-remove').click();
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('模拟写盘失败'));
  assert.deepStrictEqual(await persisted(), original, '移除写失败保留原快照和排除记录');
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 2, '失败保留勾选便于重试');
  assert(!(await page.locator('#topic-removal-notice').isVisible()));
  await page.evaluate(() => { window.__writeFail = false; });
  await revealControl(page, '#btn-topic-remove');
  await page.locator('#btn-topic-remove').click();
  let edited = await persisted();
  assert.strictEqual(edited.matches.length, 3, '只移除选中片段，同视频其他镜头保留');
  assert.strictEqual(edited.removedMatches.length, 2);
  assert.strictEqual(edited.updatedAt, original.updatedAt, '人工移除不冒充搜索更新');
  assert(await page.locator('#view-grouped').isChecked());
  assert.strictEqual(await page.locator('#view-sort').inputValue(), 'name');
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null);
  await page.locator('#topic-removal-undo').click();
  assert.strictEqual((await persisted()).matches.length, 5);
  assert.strictEqual((await persisted()).removedMatches.length, 0);
  assert(!(await page.locator('#topic-removal-notice').isVisible()));
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(0).check();
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(1).check();
  await closeCompactMenus(page);
  await page.locator('#results .card').nth(1).click({ button: 'right' });
  assert.deepStrictEqual(await page.locator('.result-context-menu button:visible').allTextContents(),
    ['评估美学分', '添加到主题', '从主题移除', '调整评分', '找更像所选的', '取消全部选择', '添加标签', '添加到新文件夹', '导出为时间线（PR / 达芬奇）', '排除此素材所在的最小子文件夹']);
  assert.strictEqual((await persisted()).matches.length, 5, '右键不移除片段');
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 2, '主题右键保留多选');
  await closeCompactMenus(page);
  await page.locator('#results .card').nth(2).click({ button: 'right' });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 1, '右键未选片段改为单选');
  await page.keyboard.press('Escape');
  await page.evaluate(() => Search.clearSelection());
  await page.locator('#results .card').nth(0).click();
  await page.locator('#results .card').nth(1).click({ modifiers: ['Shift'] });
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 2, '主题分组排序下支持连续选择');
  await page.locator('#results .card').nth(1).click({ button: 'right' });
  await page.locator('#btn-topic-remove').click();
  edited = await persisted();
  const excluded = edited.removedMatches.map((record) => record.key);
  assert.strictEqual(edited.matches.length, 3);
  assert.strictEqual(await page.evaluate((id) => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list()
    .entries.find((entry) => entry.id === id).matches.length, fixture.siblingId), 5, '不影响其他主题');
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '本地编辑不搜索');
  await page.locator('#topic-back').click();
  await page.locator('.warehouse-card').filter({ has: page.locator('h2', { hasText: '人工整理测试' }) }).first()
    .locator('.warehouse-card-open').click();
  await page.waitForFunction(() => Search.getRawMatches().length === 3 && !Search.isBusy());
  assert((await page.locator('#topic-removed').textContent()).includes('(2)'));
  await page.locator('#topic-update').click();
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.getElementById('topic-update').textContent === '更新结果' && !Search.isBusy());
  edited = await persisted();
  const refreshedKeys = edited.matches.map((match) => JSON.stringify([match.eagleItemId, match.original_start_frame, match.original_end_frame]));
  assert(excluded.every((key) => !refreshedKeys.includes(key)), '更新后持续排除已移除片段');
  assert(excluded.every((key) => !edited.newKeys.includes(key)), '被排除片段不能计入本次新增');
  assert.strictEqual(edited.removedMatches.length, 2);
  const requestsAfterUpdate = await page.evaluate(() => window.__requests.length);
  await revealControl(page, '#view-min-dur');
  await page.locator('#view-min-dur').fill('5');
  await revealControl(page, '#view-min-dur');
  await page.locator('#view-min-dur').dispatchEvent('change');
  await closeCompactMenus(page);
  await revealControl(page, '#topic-removed');
  await page.locator('#topic-removed').click();
  await page.locator('#topic-removed-query').fill('不存在的视频');
  assert.strictEqual(await page.locator('#topic-removed-list input').count(), 0);
  await page.locator('#topic-removed-query').fill('城市街道');
  assert.strictEqual(await page.locator('#topic-removed-list input').count(), 2);
  await page.locator('#topic-removed-list input').first().check();
  const beforeRestore = edited.matches.length;
  await page.locator('#topic-removed-restore').click();
  edited = await persisted();
  assert.strictEqual(edited.matches.length, beforeRestore + 1, '恢复立即返回完整主题快照');
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 0, '恢复不绕过当前时长筛选');
  assert.strictEqual(edited.removedMatches.length, 1);
  assert.strictEqual(await page.locator('#topic-removed-list input').count(), 1);
  await page.locator('#topic-removed-all').check();
  await page.evaluate(() => { window.__writeFail = true; });
  await page.locator('#topic-removed-restore').click();
  assert((await page.locator('#topic-removed-status').textContent()).includes('模拟写盘失败'));
  assert.strictEqual((await persisted()).removedMatches.length, 1, '恢复写失败保留排除');
  assert(await page.locator('#topic-removed-list input').first().isChecked(), '失败保留恢复选择');
  await page.evaluate(() => { window.__writeFail = false; });
  if (process.env.TOPIC_REMOVAL_SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(process.env.TOPIC_REMOVAL_SCREENSHOT_DIR, 'removed-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.screenshot({ path: path.join(process.env.TOPIC_REMOVAL_SCREENSHOT_DIR, 'removed-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  }
  await page.locator('#topic-removed-restore').click();
  assert.strictEqual((await persisted()).removedMatches.length, 0);
  assert((await page.locator('#topic-removed-list').textContent()).includes('暂无已移除片段'));
  await page.keyboard.press('Escape');
  assert(!(await page.locator('#topic-removed-dialog').isVisible()));
  assert.strictEqual(await page.evaluate(() => window.__requests.length), requestsAfterUpdate, '恢复不请求搜索');
  assert.strictEqual(await page.evaluate(() => JSON.stringify(window.__items)), fixture.items, '不写入 Eagle 原素材');
  await revealControl(page, '#view-min-dur');
  await page.locator('#view-min-dur').fill('0');
  await revealControl(page, '#view-min-dur');
  await page.locator('#view-min-dur').dispatchEvent('change');
  const removedTotal = await page.evaluate((id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const source = archive.list().entries.find((entry) => entry.id === id);
    const entry = archive.add({ name: '人工整理大列表', recipe: source.recipe, view: source.view, matches: source.matches });
    archive.removeMatches(entry.id, entry.matches.map(ArchiveStore.sceneKey), entry.updatedAt, entry.revision || 0);
    return entry.matches.length;
  }, fixture.id);
  assert(removedTotal > 60, '夹具需超过一批（60）才能覆盖分批渲染');
  await openTopic('人工整理大列表');
  await revealControl(page, '#topic-removed');
  await page.locator('#topic-removed').click();
  assert.strictEqual(await page.locator('#topic-removed-list input').count(), 60, '已移除列表分批渲染');
  await page.locator('.removed-scene-more').click();
  assert.strictEqual(await page.locator('#topic-removed-list input').count(), removedTotal);
  await page.locator('#topic-removed-all').check();
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 740 });
    const bounds = await page.locator('#topic-removed-dialog').boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= width, '恢复面板在窄窗口内完整显示');
    if (process.env.TOPIC_REMOVAL_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.TOPIC_REMOVAL_SCREENSHOT_DIR, `removed-list-${width}.png`),
    });
  }
  await page.setViewportSize({ width: 1100, height: 740 });
  await page.locator('#topic-removed-restore').click();
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), removedTotal, '全选恢复包含整份已移除列表');
  await page.locator('#topic-removed-close').click();
  await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const source = window.__removalFixture;
    const matches = source.matches.slice(0, 3).map((match) => { const copy = { ...match }; delete copy.eagleItemId; return copy; });
    archive.add({ name: '人工整理旧主题', recipe: null, view: source.view, matches });
  });
  await openTopic('人工整理旧主题');
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-topic-remove');
  await page.locator('#btn-topic-remove').click();
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-topic-remove');
  await page.locator('#btn-topic-remove').click();
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), 1, '旧路径片段支持连续移除');
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-topic-remove');
  await page.locator('#btn-topic-remove').click();
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), 0);
  await revealControl(page, '#topic-removed');
  assert(await page.locator('#topic-removed').isVisible(), '清空主题后仍能打开已移除列表');
  await revealControl(page, '#topic-removed');
  await page.locator('#topic-removed').click();
  await page.locator('#topic-removed-all').check();
  await page.locator('#topic-removed-restore').click();
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), 3, '空主题可立即恢复所有片段');
  await page.locator('#topic-removed-close').click();
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  const otherBefore = await page.evaluate(async () => {
    const old = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const bundle = old.exportBundle();
    eagle.library.path = 'D:/other-fixture.library';
    const other = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    other.importBundle(bundle, { allowLibraryMove: true });
    await Warehouse.open();
    return JSON.stringify(other.list());
  });
  await page.evaluate(() => document.getElementById('btn-topic-remove').dispatchEvent(new MouseEvent('click')));
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('素材库已切换'));
  assert.strictEqual(await page.evaluate(() => JSON.stringify(ArchiveStore.open(Config.pluginPath(), eagle.library.path).list())),
    otherBefore, '同 ID 导入主题也不能被跨库旧会话修改');
  await page.evaluate((library) => { eagle.library.path = library; }, fixture.library);
  await page.locator('#topic-search').click();
  await revealControl(page, '#btn-topic-remove');
  assert(!(await page.locator('#btn-topic-remove').isVisible()), '新搜索隐藏主题移除入口');
  assert.strictEqual(await page.evaluate(() => Search.getLastQuery()), '星空', '人工整理不覆盖独立搜索会话');
  await page.evaluate((query) => {
    const input = document.getElementById('warehouse-query');
    input.value = query; input.dispatchEvent(new Event('input'));
  }, warehouseQuery);
}

async function runManualAddSmoke(page) {
  const warehouseQuery = await page.locator('#warehouse-query').inputValue();
  await revealControl(page, '#view-sort');
  await page.locator('#view-sort').selectOption('sim');
  await revealControl(page, '#view-grouped');
  await page.locator('#view-grouped').uncheck();
  // 无选中时「整理所选」入口隐藏，直接清空选择。
  await page.evaluate(() => Search.clearSelection());
  await closeCompactMenus(page);
  assert(await page.locator('#btn-topic-add').isDisabled());
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(0).check();
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(1).check();
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const selected = SearchRecipe.clone(Search.getSelectedMatches());
    const raw = SearchRecipe.clone(Search.getRawMatches());
    const recipe = SearchRecipe.clone(Search.getRecipe());
    recipe.query = '人工收录目标'; recipe.scope = { mode: 'all' }; recipe.time = { mode: 'all' };
    const matches = [selected[0], selected[1], ...raw.slice(5, 8)].map((match, index) => ({ ...match,
      similarity: [2, 2, 30.25, 20, 7][index] }));
    const target = archive.add({ name: '人工收录目标', recipe,
      view: { minDur: 0, sortBy: 'sim', grouped: false }, matches });
    const removed = archive.removeMatches(target.id, [ArchiveStore.sceneKey(matches[1])], target.updatedAt, 0).entry;
    const empty = archive.add({ name: '人工收录空目标', recipe, view: target.view, matches: [] });
    const source = archive.add({ name: '人工收录来源', recipe, view: target.view,
      matches: [{ ...selected[0], similarity: 999 }, raw[2]] });
    window.__manualFixture = { selected, raw, target, source, empty };
    return { id: target.id, emptyId: empty.id, sourceId: source.id, target: removed,
      raw: JSON.stringify(raw), query: Search.getLastQuery(), view: Search.getView(),
      requests: window.__requests.length, library: eagle.library.path };
  });
  const persisted = (id = fixture.id) => page.evaluate(async (targetId) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((value) => value.id === targetId);
    await archive.hydrateEntry(entry); return entry;
  }, id);
  const openPanel = async (id = fixture.id) => {
    await revealControl(page, '#btn-topic-add');
    await page.locator('#btn-topic-add').click();
    await page.locator('#manual-add-target').selectOption(id);
    await page.waitForFunction(() => !document.getElementById('manual-add-status').textContent.includes('正在读取'));
    await page.locator('#manual-add-existing-mode').selectOption('rescore');
  };
  const openTopic = async (name) => {
    await page.locator('#btn-archives').click();
    await page.locator('#warehouse-query').fill(name);
    await page.locator('.warehouse-card').filter({ has: page.locator('h2', { hasText: name }) }).first()
      .locator('.warehouse-card-open').click();
    await page.waitForFunction(() => !Search.isBusy() && document.body.dataset.page === 'search');
  };
  await openPanel();
  assert.strictEqual(await page.locator('#manual-add-references button').count(), 3);
  assert((await page.locator('#manual-add-references').textContent()).includes('30.3'));
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '', '不自动沿用来源分数');
  assert(await page.locator('#manual-add-submit').isDisabled());
  await page.locator('#manual-add-score').focus();
  await page.keyboard.press('ArrowUp');
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '0.1');
  await page.keyboard.press('Control+ArrowUp');
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '1.1');
  await page.keyboard.press('ArrowRight');
  assert.strictEqual(await page.locator('#manual-add-position').textContent(), '2 / 2');
  await page.locator('#manual-add-score').fill('18.6');
  await page.keyboard.press('ArrowLeft');
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '1.1', '切换保留已填分数');
  await page.locator('#manual-add-bulk-score').fill('19.8');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Control+ArrowUp');
  assert.strictEqual(await page.locator('#manual-add-bulk-score').inputValue(), '20.9');
  await page.locator('#manual-add-only-empty').uncheck();
  await page.locator('#manual-add-bulk-apply').click();
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '20.9');
  await page.locator('#manual-add-next').click();
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '20.9');
  await page.locator('#manual-add-score').fill('15.2');
  await page.locator('#manual-add-target-query').fill('人工收录目标');
  await page.keyboard.press('ArrowLeft');
  assert.strictEqual(await page.locator('#manual-add-position').textContent(), '2 / 2', '主题搜索框左右键保持原生行为');
  await page.locator('#manual-add-score').focus();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('manual-add-dialog').open);
  assert(!(await page.locator('#manual-add-dialog').isVisible()));
  assert.deepStrictEqual(await persisted(), fixture.target, '取消不写目标主题');
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 2);
  await openPanel();
  await page.locator('#manual-add-bulk-top').click();
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '30.25', '置顶分展示实际保存精度');
  await page.locator('#manual-add-next').click();
  await page.locator('#manual-add-score').fill('15.2');
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 740 });
    const bounds = await page.locator('#manual-add-dialog').boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= width, '打分面板在窄窗口完整显示');
    assert(await page.locator('#manual-add-dialog').evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth + 1));
    if (process.env.MANUAL_ADD_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.MANUAL_ADD_SCREENSHOT_DIR, `manual-add-${width}.png`),
    });
  }
  await page.setViewportSize({ width: 1100, height: 740 });
  await page.evaluate(() => { window.__writeFail = true; });
  await page.locator('#manual-add-submit').click();
  assert((await page.locator('#manual-add-status').textContent()).includes('模拟写盘失败'));
  assert.deepStrictEqual(await persisted(), fixture.target, '失败完整保留目标');
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '15.2');
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 2);
  await page.evaluate(() => { window.__writeFail = false; });
  await page.locator('#manual-add-submit').click();
  assert(!(await page.locator('#manual-add-dialog').isVisible()));
  let edited = await persisted();
  assert.strictEqual(edited.matches.length, 5, '重复片段仅更新分数，已移除片段重新加入');
  assert.strictEqual(edited.removedMatches.length, 0);
  assert.strictEqual(edited.updatedAt, fixture.target.updatedAt);
  assert.deepStrictEqual(edited.matches.filter((match) => match.manualScore).map((match) => match.similarity).sort((a, b) => b - a), [30.25, 15.2]);
  assert.strictEqual(await page.evaluate(() => document.body.dataset.topic), 'false', '添加后留在来源搜索');
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null);
  assert.strictEqual(await page.evaluate(() => JSON.stringify(Search.getRawMatches())), fixture.raw, '来源结果分数不变');
  assert.deepStrictEqual(await page.evaluate(() => Search.getView()), fixture.view);
  assert.strictEqual(await page.evaluate(() => Search.getLastQuery()), fixture.query);
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '添加只写本地主题');
  await openTopic('人工收录目标');
  assert.strictEqual(await page.locator('#results .card').first().locator('.badge-manual').count(), 1, '置顶分在同分前面');
  await page.evaluate(() => {
    window.__round = 1; window.__scoreBoostFrame = window.__manualFixture.raw[2].original_start_frame;
    SearchCache.clear();
  });
  await page.locator('#topic-update').click();
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.getElementById('topic-update').textContent === '更新结果' && !Search.isBusy());
  edited = await persisted();
  assert(edited.matches.some((match) => match.manualScore?.mode === 'top' && match.similarity === 30.25), '更新仍保留不再命中的固定人工分');
  assert(edited.matches.some((match) => match.similarity === 40 && !match.manualScore));
  assert.strictEqual(await page.locator('#results .card').first().locator('.badge-manual').count(), 0, '后来更高分正常排在固定置顶分前');
  await page.evaluate(() => { window.__round = 0; delete window.__scoreBoostFrame; });
  await openTopic('人工收录来源');
  const sourceBefore = await persisted(fixture.sourceId);
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await openPanel();
  await page.locator('#manual-add-score').fill('12.3');
  await page.evaluate((id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((value) => value.id === id);
    archive.replace(entry, entry.updatedAt);
  }, fixture.id);
  const conflictBefore = await persisted();
  await page.locator('#manual-add-submit').click();
  assert((await page.locator('#manual-add-status').textContent()).includes('已被其他操作更新'));
  assert.deepStrictEqual(await persisted(), conflictBefore, '冲突不覆盖目标');
  await page.locator('#manual-add-refresh').click();
  await page.waitForFunction(() => document.getElementById('manual-add-status').textContent.includes('参考已刷新'));
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '12.3', '显式刷新参考保留待提交分数');
  await page.locator('#manual-add-submit').click();
  assert.strictEqual(await page.locator('#topic-name').textContent(), '人工收录来源', '跨主题添加留在来源主题');
  assert.deepStrictEqual(await persisted(fixture.sourceId), sourceBefore, '来源主题原有分数不变');
  assert((await persisted()).matches.some((match) => match.manualScore?.value === 12.3));
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await openPanel(fixture.emptyId);
  assert(await page.locator('#manual-add-top').isDisabled(), '空主题无置顶参考');
  await page.locator('#manual-add-bulk-score').fill('0');
  await page.locator('#manual-add-bulk-apply').click();
  await page.locator('#manual-add-submit').click();
  assert.strictEqual((await persisted(fixture.emptyId)).matches[0].manualScore.value, 0);
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await openPanel();
  await page.locator('#manual-add-score').fill('8');
  const crossBefore = await persisted();
  await page.evaluate(() => { eagle.library.path = 'D:/different-scoring.library'; });
  await page.locator('#manual-add-submit').click();
  assert((await page.locator('#manual-add-status').textContent()).includes('素材库已改变'));
  await page.evaluate((library) => { eagle.library.path = library; }, fixture.library);
  assert.deepStrictEqual(await persisted(), crossBefore, '跨库旧面板不能写入');
  await page.locator('#manual-add-cancel').click();
  await page.locator('#topic-search').click();
  assert.strictEqual(await page.evaluate(() => Search.getLastQuery()), fixture.query, '人工收录不覆盖搜索返回会话');
  await page.evaluate((query) => {
    const input = document.getElementById('warehouse-query'); input.value = query; input.dispatchEvent(new Event('input'));
  }, warehouseQuery);
}

async function runOrganizingFeaturesSmoke(page) {
  const query = await page.locator('#warehouse-query').inputValue();
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    // 前一段流程结束在空的新搜索页时没有当前 recipe，按同一捕获规则构造文本条件。
    const recipe = SearchRecipe.clone(Search.getRecipe() || SearchRecipe.capture('text', '新整理功能', null, null, 11));
    recipe.query = '新整理功能'; recipe.time = { mode: 'all' }; recipe.scope = { mode: 'all' };
    const a = archive.add({ name: '功能验证 A', recipe, view: { minDur: 0, sortBy: 'sim', grouped: false }, matches: [] });
    const b = archive.add({ name: '功能验证 B', recipe, view: a.view, matches: [] });
    return { a: a.id, b: b.id, updatedAt: a.updatedAt, library: eagle.library.path };
  });
  const read = (id = fixture.a) => page.evaluate(async (id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((value) => value.id === id);
    await archive.hydrateEntry(entry); return entry;
  }, id);
  const card = (name) => page.locator('.warehouse-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill('功能验证');
  await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 2);
  await card('功能验证 A').locator('.warehouse-favorite').click();
  assert.strictEqual((await read()).favorite, true);
  assert.strictEqual((await read()).updatedAt, fixture.updatedAt, '星标不改变搜索更新时间');
  assert.strictEqual(await page.locator('.warehouse-card h2').first().textContent(), '功能验证 A');
  await page.locator('#warehouse-favorites').click();
  assert.strictEqual(await page.locator('.warehouse-card').count(), 1);
  await page.locator('#warehouse-favorites').click();
  await page.locator('#warehouse-view-list').click();
  assert.strictEqual(await card('功能验证 A').locator('.warehouse-favorite').getAttribute('aria-pressed'), 'true');
  await page.locator('#topic-search').click();
  await page.evaluate(async () => Search.run('新整理功能', 11, await SearchRecipe.currentContext()));
  const requests = await page.evaluate(() => window.__requests.length);
  const rawBefore = await page.evaluate(() => JSON.stringify(Search.getRawMatches()));
  await closeCompactMenus(page);
  for (let index = 0; index < 3; index++) await page.locator('#results .pick').nth(index).check();
  await revealControl(page, '#btn-topic-add');
  await page.locator('#btn-topic-add').click();
  assert((await page.locator('#manual-add-target option').nth(1).textContent()).startsWith('★ 功能验证 A'));
  await page.locator('#manual-add-target').selectOption(fixture.a);
  await page.waitForFunction(() => !document.getElementById('manual-add-status').textContent.includes('正在读取'));
  assert(await page.locator('#manual-add-only-empty').isChecked());
  assert.strictEqual(await page.locator('#manual-add-overview button').count(), 3);
  await page.locator('#manual-add-score').fill('13.276');
  await page.locator('#manual-add-next-empty').click();
  assert.strictEqual(await page.locator('#manual-add-position').textContent(), '2 / 3');
  await page.locator('#manual-add-bulk-score').fill('4');
  await page.locator('#manual-add-bulk-apply').click();
  await page.locator('#manual-add-overview button').first().click();
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '13.276', '只填未评分保留精确人工值');
  assert(await page.locator('#manual-add-next-empty').isDisabled());
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 720 });
    const layout = await page.locator('#manual-add-dialog').evaluate((dialog) => ({
      width: dialog.clientWidth, scroll: dialog.scrollWidth,
      submitVisible: dialog.querySelector('#manual-add-submit').getBoundingClientRect().width > 0,
    }));
    assert(layout.scroll <= layout.width + 1 && layout.submitVisible, `${width}px评分面板不横向溢出`);
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-organizing-${width}.png`) });
  }
  await page.setViewportSize({ width: 1100, height: 720 });
  const beforeModalUndo = await read();
  await page.locator('#manual-add-bulk-apply').focus();
  await page.keyboard.press('Control+z');
  assert.deepStrictEqual(await read(), beforeModalUndo, '面板打开时不撤销已保存事务');
  await page.locator('#manual-add-submit').click();
  assert(!(await page.locator('#manual-add-dialog').isVisible()));
  const added = await read();
  assert.deepStrictEqual(added.matches.map((match) => match.similarity), [13.276, 4, 4]);
  assert.strictEqual(await page.evaluate(() => JSON.stringify(Search.getRawMatches())), rawBefore);
  assert(!(await page.locator('#btn-organize-undo').isDisabled()));
  await page.locator('#query').focus();
  await page.keyboard.press('Control+z');
  assert.deepStrictEqual((await read()).matches, added.matches, '输入框内Ctrl+Z不撤销主题数据');
  await page.locator('#btn-archives').focus();
  await page.keyboard.press('Control+z');
  assert.strictEqual((await read()).matches.length, 0, 'Ctrl+Z撤销收录');
  assert.strictEqual((await read()).favorite, true, '撤销收录保留星标');
  assert.strictEqual(await page.evaluate(() => JSON.stringify(Search.getRawMatches())), rawBefore);

  // Two commits to the same theme, then undo both without navigation.
  for (let index = 0; index < 2; index++) {
    await closeCompactMenus(page);
    await page.locator('#results .pick').first().check();
    await revealControl(page, '#btn-topic-add');
    await page.locator('#btn-topic-add').click();
    await page.locator('#manual-add-target').selectOption(fixture.a);
    await page.waitForFunction(() => !document.getElementById('manual-add-status').textContent.includes('正在读取'));
    await page.locator('#manual-add-existing-mode').selectOption('rescore');
    await page.locator('#manual-add-score').fill(String(10 + index));
    await page.locator('#manual-add-submit').click();
  }
  assert.strictEqual((await read()).matches[0].similarity, 11);
  await page.locator('#btn-archives').focus();
  await page.keyboard.press('Control+z');
  assert.strictEqual((await read()).matches[0].similarity, 10);
  await page.keyboard.press('Control+z');
  assert.strictEqual((await read()).matches.length, 0, '同主题连续撤销恢复提交前状态');

  // Undo an in-place score adjustment, including write failure and retry.
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-topic-add');
  await page.locator('#btn-topic-add').click();
  await page.locator('#manual-add-target').selectOption(fixture.a);
  await page.waitForFunction(() => !document.getElementById('manual-add-status').textContent.includes('正在读取'));
  await page.locator('#manual-add-score').fill('17.123');
  await page.locator('#manual-add-submit').click();
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill('功能验证 A');
  await card('功能验证 A').locator('.warehouse-card-open').click();
  await page.waitForFunction(() => !Search.isBusy() && document.getElementById('topic-name').textContent === '功能验证 A');
  assert.strictEqual(await page.locator('#topic-favorite').getAttribute('aria-pressed'), 'true');
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-topic-score');
  await page.locator('#btn-topic-score').click();
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '17.123');
  await page.locator('#manual-add-score').fill('18.765');
  await page.locator('#manual-add-submit').click();
  await page.evaluate(() => { window.__writeFail = true; });
  await page.locator('#btn-organize-undo').click();
  assert.strictEqual((await read()).matches[0].similarity, 18.765, '撤销写失败保留原数据');
  assert(!(await page.locator('#btn-organize-undo').isDisabled()), '失败后仍可重试撤销');
  await page.evaluate(() => { window.__writeFail = false; });
  await page.locator('#btn-organize-undo').focus();
  await page.keyboard.press('Control+z');
  assert.strictEqual((await read()).matches[0].similarity, 17.123);
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches()[0].similarity), 17.123, '就地撤销刷新当前结果');
  assert.strictEqual(await page.evaluate(() => window.__requests.length), requests, '全部整理及撤销不发搜索请求');

  await page.locator('#topic-favorite').click();
  assert.strictEqual((await read()).favorite, false);
  await page.locator('#btn-organize-undo').click();
  assert.strictEqual((await read()).matches[0].similarity, 17.123, '后来版本变化阻止旧撤销');
  assert((await page.locator('.toast').textContent()).includes('其他操作更新'));
  await page.locator('#topic-search').click();
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill('功能验证 A');
  assert.strictEqual(await card('功能验证 A').locator('.warehouse-favorite').getAttribute('aria-pressed'), 'false');
  await page.locator('#warehouse-query').fill(query);
  await page.locator('#warehouse-view-card').click();
  await page.locator('#topic-search').click();
}

// 后续分段的夹具依赖当前搜索结果；前一段结束在空的新搜索页时重新执行一次模拟搜索。

async function runContinuousCollectionSmoke(page) {
  await ensureSearchResults(page);
  const query = await page.locator('#warehouse-query').inputValue();
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const matches = SearchRecipe.clone(Search.getRawMatches().slice(0, 5));
    matches.forEach((match, index) => { match.similarity = 30 - index; delete match.manualScore; delete match.reviewedAt; });
    const recipe = (Search.getRecipe() || SearchRecipe.capture('text', '验证条件', null, null, 11));
    const entry = archive.add({ name: '连续收录来源', recipe, matches,
      view: { sortBy: 'sim', grouped: false, minDur: 0 } });
    const target = archive.add({ name: '连续收录验证', recipe, view: entry.view, matches: [matches[0]] });
    return { id: entry.id, targetId: target.id, keys: matches.map(ArchiveStore.sceneKey),
      library: eagle.library.path, updatedAt: entry.updatedAt, requests: window.__requests.length };
  });
  const read = (id = fixture.id) => page.evaluate(async (id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((value) => value.id === id);
    await archive.hydrateEntry(entry); return entry;
  }, id);
  const open = async (name = '连续收录来源') => {
    if (await page.evaluate(() => document.body.dataset.page !== 'warehouse')) await page.locator('#btn-archives').click();
    await page.locator('#warehouse-query').fill(name);
    await page.locator('.warehouse-card').filter({ has: page.getByRole('heading', { name, exact: true }) })
      .locator('.warehouse-card-open').click();
    await page.waitForFunction((value) => !Search.isBusy() && document.getElementById('topic-name').textContent === value, name);
  };
  await open();
  // Continuous collection: protect the target's existing score and remember it.
  // 无选择时整理入口隐藏，不能强制点击隐藏按钮（会误点到下方卡片）。
  await page.evaluate(() => Search.clearSelection());
  await closeCompactMenus(page);
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()?.length || 0), 0, '收录前清空选择');
  await page.locator('#results .pick').nth(0).check();
  await closeCompactMenus(page);
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()?.length || 0), 1, '仅勾选第一个片段');
  await page.locator('#results .pick').nth(1).check();
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()?.length || 0), 2, '仅勾选两个片段');
  await revealControl(page, '#btn-topic-add');
  await page.locator('#btn-topic-add').click();
  await page.locator('#manual-add-target').selectOption(fixture.targetId);
  await page.waitForFunction(() => document.getElementById('manual-add-impact').textContent.includes('已收录 1'));
  assert.strictEqual(await page.locator('#manual-add-existing-mode').inputValue(), 'keep');
  assert(await page.locator('#manual-add-score').isDisabled());
  await page.locator('#manual-add-next-empty').click();
  await page.locator('#manual-add-score').fill('12.345');
  await page.locator('#manual-add-submit').click();
  let target = await read(fixture.targetId);
  assert.strictEqual(target.matches[0].similarity, 30, '重复片段保留目标原机器分');
  assert.strictEqual(target.matches[0].manualScore, undefined);
  assert.strictEqual(target.matches[1].similarity, 12.345);
  assert(target.matches.every((match) => !match.reviewedAt), '来源审阅状态不传播到目标');
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-topic-add');
  await page.locator('#btn-topic-add').click();
  await page.waitForFunction((id) => document.getElementById('manual-add-target').value === id
    && !document.getElementById('manual-add-submit').disabled, fixture.targetId);
  assert((await page.locator('#manual-add-existing-info').textContent()).includes('30'));
  await page.screenshot({ path: path.join(os.tmpdir(), 'eagle-continuous-collection.png') });
  const noOpBefore = JSON.stringify(target);
  await page.locator('#manual-add-submit').click();
  assert.strictEqual(JSON.stringify(await read(fixture.targetId)), noOpBefore, '纯重复保留不改分或版本');
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '连续收录不请求搜索服务');

  await page.locator('#topic-search').click();
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill(query);
  await page.locator('#warehouse-view-card').click();
  await page.locator('#topic-search').click();
}

async function runTopicHistorySmoke(page) {
  await ensureSearchResults(page);
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const matches = Search.getRawMatches().slice(0, 3);
    const entry = archive.add({ name: '历史恢复验证', recipe: (Search.getRecipe() || SearchRecipe.capture('text', '验证条件', null, null, 11)),
      matches, view: { minDur: 0, sortBy: 'sim', grouped: false } });
    const other = archive.add({ name: '历史隔离验证', recipe: null, matches: [], view: {} });
    const edited = archive.replace({ ...entry, matches: [], summary: { matches: 0, videos: 0 }, name: '历史恢复验证当前' }, entry.updatedAt);
    return { entry, edited, other: archive.list().entries.find((item) => item.id === other.id),
      requests: window.__requests.length };
  });
  await page.locator('#btn-archives').click();
  const query = await page.locator('#warehouse-query').inputValue();
  await page.locator('#warehouse-query').fill('历史恢复验证当前');
  await page.getByRole('button', { name: '打开主题 历史恢复验证当前', exact: true }).click();
  await revealControl(page, '#topic-history');
  await page.locator('#topic-history').click();
  await page.locator('#topic-history-dialog .topic-history-row button').first().click();
  await page.locator('#topic-changes-dialog').waitFor();
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 720 });
    const bounds = await page.locator('#topic-changes-dialog').boundingBox();
    assert(bounds.x >= 15 && bounds.x + bounds.width <= width - 15 && bounds.y >= 15, '历史预览居中且窄窗完整可见');
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-topic-history-${width}.png`) });
  }
  await page.locator('#topic-changes-cancel').click();
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), 0, '取消历史预览不改当前结果');
  await page.locator('#topic-history-dialog .topic-history-row button').first().click();
  await page.evaluate(() => { window.__writeFail = true; });
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.getElementById('topic-changes-error').textContent.includes('模拟写盘失败'));
  await page.evaluate(() => { window.__writeFail = false; });
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.getElementById('topic-name').textContent === '历史恢复验证');
  const restored = await page.evaluate((id) => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.id === id), fixture.entry.id);
  assert(restored.revision > fixture.edited.revision);
  assert.deepStrictEqual(restored.matches, fixture.entry.matches);
  assert.deepStrictEqual(await page.evaluate((id) => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.id === id), fixture.other.id), fixture.other);
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '历史恢复不调用搜索服务');
  await page.setViewportSize({ width: 1100, height: 720 });
  // 已落盘后显示失败须明确告知，不能把成功写入当成待重试事务。
  await revealControl(page, '#topic-history');
  await page.locator('#topic-history').click();
  await page.locator('#topic-history-dialog .topic-history-row button').first().click();
  await page.locator('#topic-changes-dialog').waitFor();
  await page.evaluate(() => {
    const original = Search.loadResults;
    Search.loadResults = async (...args) => {
      Search.loadResults = original;
      throw new Error('模拟界面刷新失败');
    };
  });
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('恢复已保存，界面刷新失败'));
  await page.locator('#topic-back').click();
  await page.locator('#warehouse-query').fill('历史恢复验证当前');
  await page.getByRole('button', { name: '打开主题 历史恢复验证当前', exact: true }).click();
  // 预览期间其他窗口改动主题，不能用旧候选覆盖。
  await page.locator('#topic-update').click();
  await page.locator('#topic-changes-dialog').waitFor();
  await page.evaluate((id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((item) => item.id === id);
    archive.replace({ ...entry, name: '其他窗口修改' }, entry.updatedAt);
  }, fixture.entry.id);
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.getElementById('topic-changes-error').textContent.includes('其他操作更新'));
  await page.evaluate(() => { eagle.library.path = 'D:/another.library'; });
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.getElementById('topic-changes-error').textContent.includes('已切换'));
  await page.evaluate(() => { eagle.library.path = 'D:/fixture.library'; });
  await page.locator('#topic-changes-cancel').click();
  await page.locator('#topic-back').click();
  await page.locator('#warehouse-query').fill('其他窗口修改');
  await page.getByRole('button', { name: '打开主题 其他窗口修改', exact: true }).click();
  await page.locator('#topic-update').click();
  await page.locator('#topic-changes-dialog').waitFor();
  const beforeLateSwitch = await page.evaluate(() => Search.getRawMatches());
  await page.evaluate(() => document.getElementById('topic-changes-dialog').addEventListener('close', () => {
    eagle.library.path = 'D:/another.library';
  }, { once: true, capture: true }));
  await page.locator('#topic-changes-apply').click();
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已保存到原素材库'));
  assert.deepStrictEqual(await page.evaluate(() => Search.getRawMatches()), beforeLateSwitch, '提交后切库不把旧库候选装入新库页面');
  await page.evaluate(() => { eagle.library.path = 'D:/fixture.library'; });
  await page.locator('#topic-search').click();
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill(query);
  await page.locator('#topic-search').click();
}

async function runTopicCopySmoke(page) {
  await ensureSearchResults(page);
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const match = { ...Search.getRawMatches()[0], similarity: 23.75, reviewedAt: '2026-10-20T00:00:00Z',
      manualScore: { value: 23.75, mode: 'custom', scoredAt: '2026-10-20T00:00:00Z' } };
    const removed = { ...match, original_start_frame: 99900, original_end_frame: 99950 };
    let source = archive.add({ name: '复制完整主题验证', recipe: (Search.getRecipe() || SearchRecipe.capture('text', '验证条件', null, null, 11)),
      matches: [match], view: { sortBy: 'sim', grouped: false, minDur: 0 } });
    source = archive.replace({ ...source, favorite: true, cover: { dataUrl: 'data:image/jpeg;base64,YQ==' },
      removedMatches: [{ key: ArchiveStore.sceneKey(removed), match: removed, removedAt: '2026-10-20T00:00:00Z' }] }, source.updatedAt);
    return { source: archive.list().entries.find((entry) => entry.id === source.id),
      count: archive.list().entries.length, requests: window.__requests.length };
  });
  await page.locator('#btn-archives').click();
  const query = await page.locator('#warehouse-query').inputValue();
  await page.locator('#warehouse-query').fill('复制完整主题验证');
  const card = page.locator('.warehouse-card').filter({ has: page.locator('h2', { hasText: '复制完整主题验证' }) });
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('#entry-name').fill('尚未保存的名称');
  await page.locator('#entry-copy').click();
  assert.strictEqual(await page.locator('#topic-copy-name').inputValue(), '复制完整主题验证 副本');
  await page.keyboard.press('Escape');
  assert.strictEqual(await page.locator('#entry-name').inputValue(), '尚未保存的名称', '取消副本保留原编辑输入');
  await page.locator('#entry-copy').click();
  await page.locator('#topic-copy-name').fill('新的独立副本');
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 720 });
    const bounds = await page.locator('#topic-copy-dialog').boundingBox();
    assert(bounds.x >= 15 && bounds.x + bounds.width <= width - 15);
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-topic-copy-${width}.png`) });
  }
  await page.evaluate(() => { eagle.library.path = 'D:/another.library'; });
  await page.locator('#topic-copy-dialog button[type=submit]').click();
  assert((await page.locator('#topic-copy-error').textContent()).includes('已切换'));
  await page.evaluate(() => { eagle.library.path = 'D:/fixture.library'; window.__writeFail = true; });
  await page.locator('#topic-copy-dialog button[type=submit]').click();
  await page.waitForFunction(() => document.getElementById('topic-copy-error').textContent.includes('模拟写盘失败'));
  assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.length), fixture.count);
  await page.evaluate(() => { window.__writeFail = false; });
  await page.locator('#topic-copy-dialog button[type=submit]').click();
  await page.waitForFunction(() => document.getElementById('topic-name').textContent === '新的独立副本');
  const copy = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '新的独立副本'));
  assert.notStrictEqual(copy.id, fixture.source.id);
  assert.deepStrictEqual(copy.matches, fixture.source.matches);
  assert.deepStrictEqual(copy.removedMatches, fixture.source.removedMatches);
  assert.deepStrictEqual(copy.cover, fixture.source.cover);
  assert.strictEqual(copy.updatedAt, fixture.source.updatedAt);
  assert.deepStrictEqual(await page.evaluate((id) => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.id === id), fixture.source.id), fixture.source);
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '复制主题不搜索');
  await page.setViewportSize({ width: 1100, height: 720 });
  await revealControl(page, '#topic-edit');
  await page.locator('#topic-edit').click();
  await page.locator('#entry-copy').click();
  await page.evaluate((id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((item) => item.id === id);
    archive.setFavorite(id, false, entry.updatedAt, entry.revision);
  }, copy.id);
  await page.locator('#topic-copy-dialog button[type=submit]').click();
  await page.waitForFunction(() => document.getElementById('topic-copy-error').textContent.includes('其他操作更新'));
  assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.length), fixture.count + 1);
  await page.locator('#topic-copy-dialog').getByRole('button', { name: '取消', exact: true }).click();
  await page.locator('#entry-cancel').click();
  await page.locator('#topic-search').click();
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill(query);
  await page.locator('#topic-search').click();
}

module.exports = { runRemovalSmoke, runManualAddSmoke, runOrganizingFeaturesSmoke, runContinuousCollectionSmoke, runTopicHistorySmoke, runTopicCopySmoke };
