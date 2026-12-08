const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-worker-test-'));
const source = fs.readFileSync(path.join(__dirname, '../js/archiveStore.js'), 'utf8');
const workerSource = fs.readFileSync(path.join(__dirname, '../js/archiveWorker.js'), 'utf8');
const context = { require };
vm.runInNewContext(`${source}\nthis.archive = ArchiveStore;`, context);
const fixture = (name) => {
  const location = path.join(root, name);
  fs.mkdirSync(path.join(location, 'js'), { recursive: true });
  fs.writeFileSync(path.join(location, 'js', 'archiveStore.js'), source);
  fs.writeFileSync(path.join(location, 'js', 'archiveWorker.js'), workerSource);
  return location;
};
const manifest = (location) => path.join(location, 'warehouse', fs.readdirSync(path.join(location, 'warehouse')).find((name) => name.endsWith('.json')));

(async () => {
  try {
    const library = 'D:/worker-fixture.library';
    const originalRoot = fixture('source');
    const store = context.archive.open(originalRoot, library);
    const entry = store.add({ name: 'synthetic snapshot', recipe: { query: 'fixture', payload: { image_base64: 'a'.repeat(1024 * 1024) } },
      view: {}, matches: Array.from({ length: 1000 }, (_, i) => ({ video_path: 'D:/fixture.mp4', start_frame: i, end_frame: i + 1 })) });
    store.setCover(entry.id, { dataUrl: 'data:image/jpeg;base64,YQ==', frame: 10 });
    store.remove(entry.id);
    const listing = await store.listAsync();
    assert.strictEqual(listing.trash[0].entry.id, entry.id);
    assert(Object.getOwnPropertyDescriptor(listing.trash[0].entry, 'matches').get, '异步清单保留资源懒加载');
    assert.deepStrictEqual(JSON.stringify(await store.backupsAsync()), JSON.stringify(store.backups()));
    assert.deepStrictEqual(JSON.stringify(await store.entryHistoryAsync(entry.id)), JSON.stringify(store.entryHistory(entry.id)));
    const bundle = await store.exportBundleAsync();
    assert.strictEqual(JSON.parse(bundle).version, 1);
    const portableRoot = fixture('portable');
    const portable = context.archive.open(portableRoot, library);
    assert.strictEqual(await portable.importBundleAsync(bundle), 0);
    const restored = portable.restore(portable.list().trash[0].trashId);
    await portable.hydrateEntry(restored);
    assert.strictEqual(restored.matches.length, 1000);
    assert.strictEqual(restored.recipe.payload.image_base64.length, 1024 * 1024);
    assert.strictEqual(restored.cover.frame, 10);
    const before = fs.readFileSync(manifest(portableRoot), 'utf8');
    await assert.rejects(() => portable.importBundleAsync('{}'), /格式或校验和/);
    assert.strictEqual(fs.readFileSync(manifest(portableRoot), 'utf8'), before);
    fs.writeFileSync(`${manifest(portableRoot)}.lock`, JSON.stringify({ pid: process.pid }));
    await assert.rejects(() => portable.importBundleAsync(bundle), /其他窗口/);
    assert.strictEqual(fs.readFileSync(manifest(portableRoot), 'utf8'), before);
    fs.unlinkSync(`${manifest(portableRoot)}.lock`);

    // Gate startup to guarantee a main-window modification while an import is
    // queued. Only temporary fixture source is instrumented.
    const gate = path.join(portableRoot, 'continue-worker');
    const workerFile = path.join(portableRoot, 'js', 'archiveWorker.js');
    fs.writeFileSync(workerFile, `while (!require('fs').existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);\n${workerSource}`);
    const pending = portable.importBundleAsync(bundle);
    portable.category('add', '', 'concurrent category');
    const changed = fs.readFileSync(manifest(portableRoot), 'utf8');
    fs.writeFileSync(gate, 'continue');
    await assert.rejects(() => pending, /后台处理期间被其他操作更新/);
    assert.strictEqual(fs.readFileSync(manifest(portableRoot), 'utf8'), changed);

    fs.writeFileSync(workerFile, 'process.exit(0);');
    await assert.rejects(() => portable.exportBundleAsync(), /未返回结果/);
    fs.writeFileSync(workerFile, "require('worker_threads').parentPort.postMessage({ unexpected: true }); setInterval(() => {}, 1000);");
    await assert.rejects(() => portable.exportBundleAsync(), /无效结果/);
    fs.writeFileSync(workerFile, "require('worker_threads').parentPort.postMessage({ ok: true, value: 1 }); setInterval(() => {}, 1000);");
    await assert.rejects(() => portable.exportBundleAsync(), /无效结果/);
    for (const value of ['"1"', '-1', 'null']) {
      fs.writeFileSync(workerFile, `require('worker_threads').parentPort.postMessage({ ok: true, value: ${value} }); setInterval(() => {}, 1000);`);
      await assert.rejects(() => portable.importBundleAsync(bundle), /无效结果/);
      assert.strictEqual(fs.readFileSync(manifest(portableRoot), 'utf8'), changed);
    }
    fs.writeFileSync(workerFile, 'throw new Error("fixture crash");');
    await assert.rejects(() => portable.importBundleAsync(bundle), /写入结果尚未知/);
    assert.strictEqual(fs.readFileSync(manifest(portableRoot), 'utf8'), changed);
    fs.writeFileSync(workerFile, 'setInterval(() => {}, 1000);');
    await assert.rejects(() => portable.exportBundleAsync({ timeoutMs: 100 }), /超时/);
    fs.writeFileSync(workerFile, workerSource);
    assert.strictEqual(await portable.importBundleAsync(bundle), 0, 'later operations remain available after worker failures');

    // The Eagle renderer can expose worker_threads without supporting new
    // Worker(). Exercise its IPC branch, optionally with the installed host.
    let archiveChild;
    const forkOptions = [];
    const rendererContext = { require: (name) => {
      if (name === 'worker_threads') throw new Error('renderer cannot create Workers');
      if (name === 'process') return { ...process, versions: { ...process.versions, electron: '22' },
        execPath: process.env.EAGLE_ARCHIVE_TEST_EXECUTABLE || process.execPath };
      if (name === 'child_process') return { fork: (...args) => {
        forkOptions.push(args[2]);
        archiveChild = require('child_process').fork(...args);
        return archiveChild;
      } };
      return require(name);
    } };
    vm.runInNewContext(`${source}\nthis.archive = ArchiveStore;`, rendererContext);
    const batchRoot = fixture('batch');
    const batchStore = rendererContext.archive.open(batchRoot, library);
    const match = (id, score = 10) => ({ eagleItemId: id, video_path: `D:/${id}.mp4`, start_frame: 1, end_frame: 10, similarity: score });
    const manual = { ...match('manual', 44), manualScore: { value: 44, mode: 'custom', scoredAt: new Date().toISOString() } };
    const removed = match('removed');
    const recipe = { query: 'initial' };
    let first = batchStore.add({ name: 'first', recipe, matches: [manual, removed, match('gone')], view: {} });
    first = batchStore.removeMatches(first.id, [context.archive.sceneKey(removed)], first.updatedAt, first.revision).entry;
    const second = batchStore.add({ name: 'second', recipe, matches: [match('old')], view: {} });
    for (let index = 0; index < 10; index++) batchStore.category('add', '', `backup ${index}`);
    const batchSession = batchStore.createBatch(new Map([
      ['d:\\new.mp4', { id: 'new' }], ['d:\\outside.mp4', { id: 'outside' }],
    ]));
    try {
      await batchSession.initialize();
      const nextRecipe = { query: 'new search' };
      const preview = await batchSession.review(first, nextRecipe, [removed, match('new')]);
      assert.deepStrictEqual(preview, { prevCount: 2, nextCount: 2, addedCount: 1, removedCount: 1, manualCount: 1 });
      await batchSession.setCompact({
        video_paths: ['D:/new.mp4', 'D:/outside.mp4'], source_lances: ['fixture.lance'], frame_offsets: true,
        scenes: [0, 1].map((video) => [video, 1, 10, 25, 0, 0.36, '0.36s', '00:00:00', '00:00:00', 0, 12, 9]),
      }, [new Set(['d:\\new.mp4'])]);
      const scoped = await batchSession.reviewCompact(second, nextRecipe, {
        query_plan: { queries: [{ id: 'q1', text: 'new search' }] }, hits: [[0, 10, 3], [1, 10, 3]],
      }, 0);
      assert.deepStrictEqual(scoped, { prevCount: 1, nextCount: 1, addedCount: 1, removedCount: 1, manualCount: 0 });
      batchStore.setFavorite(second.id, true, second.updatedAt, second.revision);
      const previousBackups = batchStore.backups().map(({ name }) => name);
      const conflicted = await batchSession.replaceBatch([second.id]);
      assert.strictEqual(conflicted.succeeded.length, 0);
      assert.strictEqual(conflicted.failed.length, 1);
      assert.deepStrictEqual(batchStore.backups().map(({ name }) => name), previousBackups);
      const committed = await batchSession.replaceBatch([first.id, second.id]);
      assert.deepStrictEqual(committed.succeeded, [{ id: first.id, count: 2, newCount: 1 }]);
      assert.strictEqual(committed.failed[0].id, second.id);
      assert.match(committed.failed[0].message, /其他操作更新/);
      const backups = batchStore.backups().map(({ name }) => name);
      assert.strictEqual(backups.length, previousBackups.length + 1);
      assert(previousBackups.every((name) => backups.includes(name)));
      const saved = batchStore.list().entries.find(({ id }) => id === first.id);
      await batchStore.hydrateEntry(saved);
      assert.strictEqual(saved.revision, first.revision + 1);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(saved.matches)), [match('new'), manual]);
      assert.strictEqual(saved.removedMatches[0].key, context.archive.sceneKey(removed));
      assert.deepStrictEqual(JSON.parse(JSON.stringify(saved.newKeys)), [context.archive.sceneKey(match('new'))]);
    } finally { await batchSession.close(); }
    assert(!fs.readdirSync(path.join(batchRoot, 'warehouse')).some((name) => name.startsWith('.batch-')));
    const abandoned = batchStore.createBatch(new Map());
    const current = batchStore.list().entries.find(({ id }) => id === first.id);
    const preview = await abandoned.review(current, recipe, [match('discarded')]);
    assert.strictEqual(preview.addedCount, 1);
    const exited = require('events').once(archiveChild, 'exit');
    archiveChild.disconnect();
    await exited;
    assert(!fs.readdirSync(path.join(batchRoot, 'warehouse')).some((name) => name.startsWith('.batch-')));
    assert.strictEqual(batchStore.list().entries.find(({ id }) => id === first.id).revision, current.revision);
    const largeImage = 'data:image/jpeg;base64,' + 'A'.repeat(130000);
    const visual = batchStore.add({ name: 'visual', recipe: { kind: 'visual', query: '视觉',
      payload: { image_base64: largeImage } }, matches: [match('old')], view: {} });
    let receivedVisualImage = null;
    const server = require('http').createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.image_base64) receivedVisualImage = body.image_base64;
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      response.end(require('zlib').gzipSync(JSON.stringify({ success: true,
        matches: body.query === '镜头🌅' || body.image_base64 === largeImage ? [match('new'), match('outside')] : [] })));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const network = batchStore.createBatch(new Map([
      ['d:\\new.mp4', { id: 'new' }], ['d:\\outside.mp4', { id: 'outside' }],
    ]));
    try {
      await network.initialize();
      assert(forkOptions.every((opts) => opts?.serialization === 'json'), 'Electron 渲染进程子进程必须使用 json IPC 避开 v8.serialize 缩容崩溃');
      const loadedVisual = await network.loadRecipe(visual);
      assert.deepStrictEqual(loadedVisual.payload.image_base64, { __archiveRecipeImage: visual.id });
      const visualResp = await network.request(`http://127.0.0.1:${server.address().port}/search_visual`, {
        ...loadedVisual.payload,
      }, 5000);
      assert.deepStrictEqual(visualResp, { ok: true, status: 200, data: { archiveResponse: true } });
      assert.strictEqual(receivedVisualImage, largeImage);
      const visualStats = await network.reviewFile(visual, null);
      assert.strictEqual(visualStats.addedCount, 2);
      const visualCommit = await network.replaceBatch([visual.id]);
      assert.strictEqual(visualCommit.succeeded.length, 1);
      const savedVisual = batchStore.list().entries.find(({ id }) => id === visual.id);
      await batchStore.hydrateEntry(savedVisual, ['recipe']);
      assert.strictEqual(savedVisual.recipe.payload.image_base64, largeImage);
      const response = await network.request(`http://127.0.0.1:${server.address().port}/search`, {
        query: '镜头🌅', allowed_video_paths: ['d:\\new.mp4'],
      }, 5000);
      assert.deepStrictEqual(response, { ok: true, status: 200, data: { archiveResponse: true } });
      const stats = await network.reviewFile(current, recipe);
      assert.strictEqual(stats.addedCount, 0);
      assert.strictEqual(stats.removedCount, 0);
      assert.strictEqual(stats.manualCount, 1);
    } finally {
      await network.close();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.strictEqual(JSON.parse(await batchStore.exportBundleAsync()).version, 1);

    // Worker-offloaded compact membership index (including Eagle child_process IPC branch).
    const legacyTopic = batchStore.add({ name: 'legacy-path', recipe: null, view: {},
      matches: [{ video_path: 'D:/moved-alias.mp4', start_frame: 1, end_frame: 10, similarity: 9 }] });
    const overlapTopic = batchStore.add({ name: 'overlap', recipe: null, view: {},
      matches: [{ eagleItemId: 'new', video_path: 'D:/moved-alias.mp4', start_frame: 1, end_frame: 10, similarity: 11 }] });
    const compactMembership = await batchStore.membershipIndexAsync();
    assert(compactMembership.topics.length >= 4);
    const relationContext = {
      require, setTimeout, clearTimeout, AbortController,
      document: {}, Search: { refreshTopicMembership() {} },
      eagle: { library: { path: library } },
      Config: { pluginPath: () => batchRoot },
      ArchiveStore: rendererContext.archive,
    };
    const relationSource = fs.readFileSync(path.join(__dirname, '../js/topicRelations.js'), 'utf8');
    vm.runInNewContext(relationSource.replace('  return { init,',
      '  this.inspect = { readSnapshot };\n  return { init,'), relationContext);
    const memberSnap = await relationContext.inspect.readSnapshot();
    assert(memberSnap.entries.every((item) => Object.getOwnPropertyDescriptor(item, 'matches')?.get),
      'worker membership snapshot must keep all entry matches lazy in renderer');
    const hitMoved = memberSnap.find({ eagleItemId: 'new', video_path: 'D:/moved-alias.mp4', start_frame: 1, end_frame: 10 }).map((t) => t.id);
    assert(hitMoved.includes(first.id) && hitMoved.includes(overlapTopic.id) && hitMoved.includes(legacyTopic.id));
    const hitOtherId = Array.from(memberSnap.find({ eagleItemId: 'other-item', video_path: 'D:/moved-alias.mp4', start_frame: 1, end_frame: 10 }), (t) => t.id);
    assert.deepStrictEqual(hitOtherId, [legacyTopic.id], 'other item id at same path matches only legacy topic without eagleItemId');
    const hitByPathOnly = memberSnap.find({ video_path: 'D:/new.mp4', start_frame: 1, end_frame: 10 }).map((t) => t.id);
    assert(hitByPathOnly.includes(first.id) && hitByPathOnly.includes(overlapTopic.id));
    const abortController = new AbortController();
    abortController.abort();
    await assert.rejects(() => batchStore.membershipIndexAsync({ signal: abortController.signal }), { name: 'AbortError' });

    const unsupported = context.archive.open(path.join(root, 'missing-worker'), library);
    await assert.rejects(() => unsupported.exportBundleAsync(), /缺少仓库后台处理程序/);
    const noWorkerContext = { require: (name) => {
      if (name === 'worker_threads') throw new Error('not supported');
      return require(name);
    } };
    vm.runInNewContext(`${source}\nthis.archive = ArchiveStore;`, noWorkerContext);
    await assert.rejects(() => noWorkerContext.archive.open(originalRoot, library).exportBundleAsync(), /不支持仓库后台处理/);

    const packed = JSON.parse(fs.readFileSync(manifest(originalRoot), 'utf8'));
    fs.writeFileSync(path.join(manifest(originalRoot).replace(/\.json$/, '-assets'), packed.trash[0].entry.matchesRef), '[]');
    await assert.rejects(() => store.exportBundleAsync(), /校验失败/);
    console.log('worker bundle roundtrip, concurrent revision, failure protection, exit, timeout and compatibility tests passed');
  } finally {
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('eagle-worker-test-')) fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
