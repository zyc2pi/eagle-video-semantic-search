/* 独立浏览器端到端测试。需通过 NODE_PATH 提供 playwright；不访问用户的 Eagle 库或配置。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const { openWarehouseBatchMenu, revealControl, closeCompactMenus, selectPreviewLayout } = require('./smoke/helpers');
const { runCategoryPickerSmoke, runWarehouseSelectionSmoke, runWarehouseUsabilitySmoke, runBatchUpdateSmoke } = require('./smoke/warehouse');
const { runRemovalSmoke, runManualAddSmoke, runOrganizingFeaturesSmoke, runContinuousCollectionSmoke, runTopicHistorySmoke, runTopicCopySmoke } = require('./smoke/topics');
const { runCompactLayoutSmoke, runPreviewPlaybackSmoke, runMediaDragSmoke, runResultRelationsSmoke, runTheme } = require('./smoke/preview');
const { runSessionScope, runFolderScope } = require('./smoke/scope');
const { runAesthetics, runExtensions, runFilters, runResultSelection, runFileDedup } = require('./smoke/search');

async function main() {
  const root = path.resolve(__dirname, '..');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  let page;
  let fixtureDir;
  const errors = [];
  const clipRequests = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (request) => {
      if (/\/(get_clip|prepare_edit_clip|clip_file)(?:[?\/]|$)/.test(request.url())) clipRequests.push(request.url());
    });
    await page.route('**/*', (route) => route.fulfill({ status: 200, body: '' }));
    await page.goto('http://warehouse.fixture/');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link[^>]*>/g, '');
    await page.setContent(html);
    await page.addStyleTag({ path: path.join(root, 'css/style.css') });
    await page.evaluate((projectDiskFixture) => {
      const files = new Map();
      const directories = new Set();
      let nextId = 0;
      window.__files = files;
      window.__requests = [];
      window.__describeRequests = [];
      window.__round = 0;
      window.__fail = false;
      window.__writeFail = false;
      window.__sourceMissing = false;
      if (projectDiskFixture) window.process = { pid: 12345, platform: 'win32' };
      const fsMock = {
        existsSync: (file) => files.has(file) || directories.has(file) || file.startsWith('D:/fixture/')
          || file === '/fixture-plugin/js/archiveWorker.js',
        readFileSync: (file) => { if (!files.has(file)) throw new Error('ENOENT'); return files.get(file); },
        writeFileSync: (file, value, options) => {
          if (options?.flag === 'wx' && files.has(file)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
          files.set(file, value);
        },
        statSync: (file) => {
          if (file.startsWith('D:/fixture/')) window.__mediaStatCalls = (window.__mediaStatCalls || 0) + 1;
          if (!files.has(file) && !file.startsWith('D:/fixture/')) throw new Error('ENOENT');
          return { size: String(files.get(file) || 'fixture').length, mtimeMs: 1, isFile: () => true };
        },
        promises: {
          readFile: async (file) => { if (!files.has(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(file); },
          readdir: async (dir) => fsMock.readdirSync(dir),
          open: async (file) => {
            files.set(file, '');
            return {
              write: async (value) => {
                files.set(file, files.get(file) + value);
                return { bytesWritten: new TextEncoder().encode(value).length };
              },
              close: async () => {},
            };
          },
        },
        renameSync: (from, to) => {
          if (window.__writeFail) throw new Error('模拟写盘失败');
          files.set(to, files.get(from)); files.delete(from);
        },
        mkdirSync: (dir) => directories.add(dir),
        mkdtempSync: (prefix) => { const dir = `${prefix}${++nextId}`; directories.add(dir); return dir; },
        linkSync: (from, to) => {
          if (files.has(to)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
          if (!files.has(from)) throw new Error('ENOENT');
          files.set(to, files.get(from));
        },
        rmSync: (dir) => { for (const file of files.keys()) if (file.startsWith(`${dir}/`)) files.delete(file); },
        unlinkSync: (file) => files.delete(file),
        readdirSync: (dir) => [...files.keys()].filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(dir.length + 1)),
      };
      window.require = (module) => {
        if (module === 'fs') return fsMock;
        if (module === 'electron') return {};
        if (module === 'buffer') return { Buffer: { byteLength: (value) => new TextEncoder().encode(value).length } };
        if (module === 'timers') return { setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window) };
        if (module === 'worker_threads') return { Worker: class {
          constructor(_file, { workerData }) {
            this.listeners = new Map();
            if (workerData.action === 'membership') {
              Promise.resolve().then(() => ArchiveStore.open(workerData.root, workerData.library).membershipIndex()).then(
                (value) => this.emit('message', { ok: true, value }),
                (error) => this.emit('message', { ok: false, name: error.name, error: error.message }));
              return;
            }
            assertBatch(workerData.action);
            this.session = ArchiveStore.open(workerData.root, workerData.library).batchSession(workerData.pathIds);
          }
          on(event, listener) { this.listeners.set(event, listener); }
          once(event, listener) { this.listeners.set(event, listener); }
          emit(event, payload) { const listener = this.listeners.get(event); if (listener) listener(payload); }
          async terminate() {}
          postMessage({ action, args }) {
            if (action === 'cancelRequest') { this.requestController?.abort(); return; }
            const invoke = () => {
              if (action !== 'requestUpdate') return this.session[action](...args);
              const controller = this.requestController = new AbortController();
              return this.session.requestUpdate(...args, controller.signal, async (url, body, output, _timeout, signal) => {
                const response = await window.fetch(url, { body: body.toString(), signal });
                if (signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
                files.set(output, JSON.stringify(await response.json()));
                return response.status;
              });
            };
            Promise.resolve().then(invoke).then(
              (value) => this.emit('message', { ok: true, value }),
              (error) => this.emit('message', { ok: false, name: error.name, error: error.message }));
          }
        } };
        if (module === 'process') return { pid: 12345, kill: (pid) => { if (pid !== 12345) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); } };
        if (module === 'path') return { join: (...parts) => parts.join('/'), resolve: (value) => value, sep: '/',
          dirname: (file) => file.slice(0, file.lastIndexOf('/')),
          isAbsolute: (value) => /^(?:[A-Z]:|\/)/i.test(value),
          relative: (from, to) => to === from ? '' : to.startsWith(from + '/') ? to.slice(from.length + 1) : '../../' + to };
        if (module === 'crypto') return { randomUUID: () => `test-id-${++nextId}`, createHash: () => ({ update: (value) => ({ digest: () => {
          let hash = 2166136261;
          for (const ch of String(value)) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
          return hash.toString(16).padStart(8, '0').repeat(8);
        } }) }) };
        throw new Error(`Unexpected module: ${module}`);
      };
      function assertBatch(action) { if (action !== 'batch') throw new Error('Unexpected worker task'); }
      const now = Date.now();
      window.__items = [
        { id: 'a', name: '城市街道', filePath: 'D:/fixture/a.mp4', ext: 'mp4', importedAt: now - 86400000, duration: 1000, folders: ['parent'], thumbnailURL: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="400" height="200"%3E%3Crect width="400" height="200" fill="%23465f73"/%3E%3C/svg%3E' },
        { id: 'b', name: '旧素材', filePath: 'D:/fixture/b.mp4', ext: 'mp4', importedAt: now - 86400000 * 900, duration: 100, folders: ['parent'] },
        { id: 'c', name: '新加入夜景', filePath: 'D:/fixture/c.mp4', ext: 'mp4', importedAt: now, duration: 100, folders: ['child'] },
      ];
      const folders = [{ id: 'parent', name: '风景', children: [{ id: 'child', name: '夜景', children: [] }] }];
      window.__folders = folders;
      window.__createdFolders = [];
      window.__saves = [];
      window.__items.forEach((item) => {
        item.tags = ['原标签'];
        item.save = async () => { if (window.__organizeFail) throw new Error('模拟素材保存失败'); window.__saves.push(item.id); };
      });
      window.eagle = {
        drag: { startDrag: async (paths) => { (window.__drags ||= []).push(paths); } },
        dialog: { showOpenDialog: async () => window.__directoryResult || { canceled: false, filePaths: ['D:/edit-clips'] } },
        library: { path: 'D:/fixture.library', info: async () => ({ folders }) },
        app: { isDarkColors: () => true, show: async () => {} },
        folder: { getAll: async () => folders, getSelected: async () => window.__selectedFolders || [],
          create: async ({ name }) => {
            const folder = { id: `created-${window.__createdFolders.length}`, name };
            window.__createdFolders.push(folder); return folder;
          },
          getByIds: async (ids) => [...folders, ...folders[0].children, ...window.__createdFolders].filter((f) => ids.includes(f.id)) },
        item: { getAll: async () => window.__items, getSelected: async () => [window.__items[0]],
          getIdsWithModifiedAt: async () => window.__items.map(({ id }) => ({ id })),
          get: async ({ folders, ids, fields }) => window.__items.filter((item) =>
            ids ? ids.includes(item.id) : item.folders.some((id) => folders.includes(id)))
            .map((item) => fields ? Object.fromEntries(fields.map((field) => [field, item[field]])) : item),
          getById: async (id) => window.__sourceMissing ? null : window.__items.find((item) => item.id === id),
          select: async () => {},
        },
        onPluginCreate: (callback) => { window.__create = callback; },
        onPluginShow: (callback) => { window.__show = callback; },
        onPluginRun: (callback) => { window.__run = callback; },
        onPluginHide: (callback) => { window.__hide = callback; }, onPluginBeforeExit: () => {},
        onThemeChanged: (callback) => { window.__themeChanged = callback; }, onLibraryChanged: () => {},
      };
      window.Service = { ensure: async (callback) => {
        window.__serviceCallback = callback;
        if (!window.__delayService) callback('online', '测试搜索服务已连接');
      } };
      window.__serviceResumes = 0;
      window.Service.resume = async (callback) => {
        window.__serviceResumes++;
        await window.Service.ensure(callback);
        return !window.__delayService;
      };
      window.Service.suspend = async () => {};
      const match = (id, frame, duration = 4) => ({ video_path: `D:/fixture/${id}.mp4`, video_name: id,
        original_start_frame: frame, original_end_frame: frame + duration * 25,
        start_frame: frame - 2, end_frame: frame + duration * 25 + 2,
        duration_seconds: duration, similarity: 20, fps: 25, start: '00:00:01', end: '00:00:05' });
      window.fetch = async (url, init) => {
        let result;
        if (url.includes('/indexes')) result = { indexes: [{ model: 'qihoo360-fg-clip2-base', name: 'eagle_v2_fixture_qihoo360-fg-clip2-base.lance', path: 'fixture.lance' }] };
        else if (url.endsWith('/health')) result = { success: true, protocol_version: 2,
          capabilities: { library_identity: true, index_jobs_v2: true, batch_search: !!window.__batchCapable } };
        else if (/\/(get_clip|prepare_edit_clip|clip_file)(?:[?\/]|$)/.test(url)) {
          (window.__clipRequests ||= []).push(url);
          throw new Error('预览和拖拽禁止请求片段生成');
        }
        else if (url.endsWith('/libraries/resolve')) result = { success: true, library: { id: 'fixture', path: 'D:/fixture.library', index_name: 'eagle_v2_fixture' } };
        else if (url.includes('/index/jobs')) result = { jobs: [] };
        else if (url.includes('/index/contents')) result = { video_paths: window.__items.map((i) => i.filePath) };
        else if (url.endsWith('/describe')) {
          const body = JSON.parse(init.body);
          window.__describeRequests.push({ url, body });
          if (window.__describeDelay) {
            window.__describeDelay = false;
            window.__describeAborted = false;
            init.signal?.addEventListener('abort', () => { window.__describeAborted = true; }, { once: true });
            await new Promise((resolve) => { window.__releaseDescribe = resolve; });
          }
          if (window.__describeFail) return { ok: false, status: 500,
            json: async () => ({ success: false, error: '模拟画面模型失败' }) };
          result = { success: true, prompts: ['a colorful moving pattern', 'bright shapes on a dark background'] };
        }
        else if (url.includes('/search_batch/') && url.endsWith('/cancel')) {
          window.__cancelledBatch = url.split('/').at(-2);
          result = { success: true, cancelled: true };
        }
        else if (url.includes('/search')) {
          const body = JSON.parse(init.body);
          window.__requests.push({ url, body });
          if (window.__delayNext) {
            window.__delayNext = false;
            await new Promise((resolve) => { window.__releaseSearch = resolve; });
          }
          if (window.__fail) return { ok: false, status: 500, json: async () => ({ success: false, error: '模拟搜索失败' }) };
          let matches = Array.from({ length: 70 }, (_, i) => match('a', i * 150 + 5));
          matches.push(match('a', 20000, 1), match('a', 20100, 1), match('b', 5));
          if (window.__round > 0) {
            matches.shift(); matches.push(match('c', 5), match('a', 30000));
          }
          if (window.__round === 2) matches = [];
          if (window.__scoreBoostFrame != null) matches.forEach((m) => {
            if (m.original_start_frame === window.__scoreBoostFrame) m.similarity = 40;
          });
          if (body.allowed_video_paths) matches = matches.filter((m) => body.allowed_video_paths.includes(m.video_path.replace(/\//g, '\\').toLowerCase()));
          // 断言从夹具推导，不写死数量：记录本次返回的全部片段，供用例按素材导入时间计算期望。
          window.__lastSearchMatches = matches.map((m) => ({ ...m }));
          if (url.endsWith('/search_batch')) {
            const videoPaths = [...new Set(matches.map((m) => m.video_path))];
            result = { success: true, compact: true, frame_offsets: true, video_paths: videoPaths,
              source_lances: ['fixture.lance'],
              scenes: matches.map((m) => [videoPaths.indexOf(m.video_path), m.original_start_frame,
                m.original_end_frame, m.fps, 0, m.duration_seconds, '', m.start, m.end, m.start_frame,
                m.end_frame, m.original_end_frame - m.original_start_frame]),
              results: Object.fromEntries(body.items.map((item) => [item.id, {
                query_plan: { queries: [{ id: 'q1', text: item.query, lang: 'zh', source: 'original' }] },
                hits: matches.flatMap((m, index) => item.scope_index == null
                  || body.scopes[item.scope_index].includes(m.video_path.replace(/\//g, '\\').toLowerCase())
                  ? [[index, m.similarity, m.original_start_frame]] : []),
              }])) };
          } else result = { success: true, matches };
        } else result = { success: true };
        return { ok: true, status: 200, json: async () => result };
      };
    }, !!process.env.WAREHOUSE_PROJECTS_ONLY);
    // 与 index.html 保持同一加载顺序；服务生命周期由上方模拟的 window.Service 代替。
    const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const scripts = [...indexHtml.matchAll(/<script src="(js\/[\w.]+\.js)"><\/script>/g)].map((match) => match[1])
      .filter((file) => file !== 'js/service.js');
    for (const file of scripts) {
      await page.addScriptTag({ path: path.join(root, file) });
    }
    const initResumes = await page.evaluate((delay) => {
      window.__delayService = delay;
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      window.__create({ path: '/fixture-plugin' });
      // 后台“自动检查新素材”会在开窗 20 秒后发探测请求；夹具断言请求计数，统一关闭（仅内存，不写盘）。
      Config.get().autoCheckNew = false;
      window.__run();
      const hiddenResumes = window.__serviceResumes;
      delete document.hidden;
      window.__run();
      const visibleResumes = window.__serviceResumes;
      window.__show();
      window.__run();
      return [hiddenResumes, visibleResumes, window.__serviceResumes];
    }, !!process.env.WAREHOUSE_LAYOUT_ONLY);
    // 浏览器夹具的内存文件无法传入 Node 线程；实际线程另用临时目录覆盖。
    await page.evaluate(() => {
      const open = ArchiveStore.open;
      ArchiveStore.open = (...args) => {
        const archive = open(...args);
        return { ...archive, backupsAsync: async () => archive.backups(), entryHistoryAsync: async (id) => archive.entryHistory(id) };
      };
    });
    assert.deepStrictEqual(initResumes, [0, 1, 1], '隐藏运行不启动服务，首次开窗即使错过显示事件也只启动一次');
    // 无浏览历史时默认打开全部主题；以下用例从新搜索开始。
    await page.waitForFunction(() => document.body.dataset.page === 'warehouse');
    await page.locator('#topic-search').click();
    await page.waitForFunction(() => document.body.dataset.page !== 'warehouse');
    if (process.env.WAREHOUSE_PROJECTS_ONLY) {
      await require('./smoke/editProjects').runProjectTools(page);
      assert.deepStrictEqual(errors, []);
      return;
    }
    if (process.env.WAREHOUSE_DEDUP_ONLY) {
      await runFileDedup(page);
      assert.deepStrictEqual(errors, []);
      return;
    }
    if (process.env.WAREHOUSE_AESTHETICS_ONLY) {
      await runAesthetics(page, errors);
      return;
    }
    if (process.env.WAREHOUSE_EXTENSIONS_ONLY) {
      await runExtensions(page, errors);
      return;
    }
    if (process.env.WAREHOUSE_SESSION_SCOPE_ONLY) {
      await runSessionScope(page, errors);
      return;
    }
    if (process.env.WAREHOUSE_THEME_ONLY) {
      await runTheme(page, errors);
      return;
    }
    if (process.env.WAREHOUSE_FILTER_ONLY) {
      await runFilters(page, errors);
      return;
    }
    if (process.env.WAREHOUSE_SCOPE_ONLY) {
      await runFolderScope(page, errors);
      return;
    }
    if (process.env.RESULT_SELECTION_ONLY) {
      await runResultSelection(page, errors);
      return;
    }
    if (process.env.WAREHOUSE_COLLECTION_ONLY) {
      await runContinuousCollectionSmoke(page);
      assert.deepStrictEqual(errors, []);
      console.log('continuous collection, duplicate protection and recent target smoke passed');
      return;
    }
    if (process.env.WAREHOUSE_BATCH_ONLY) {
      await runBatchUpdateSmoke(page);
      assert.deepStrictEqual(errors, []);
      console.log('batch topic update by category, selective apply, conflict, stop and offline guard smoke passed');
      return;
    }
    if (process.env.WAREHOUSE_CATEGORY_ONLY) {
      await runCategoryPickerSmoke(page);
      assert.deepStrictEqual(errors, []);
      console.log('inline category creation, recent ordering, cancellation, write failure and library guards smoke passed');
      return;
    }
    if (process.env.WAREHOUSE_SELECTION_ONLY) {
      await runWarehouseSelectionSmoke(page);
      assert.deepStrictEqual(errors, []);
      console.log('warehouse box selection, context actions, deletion, retry and library guards smoke passed');
      return;
    }
    if (process.env.WAREHOUSE_PREVIEW_ONLY) {
      fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-warehouse-media-'));
      const videoPath = path.join(fixtureDir, 'preview.mp4');
      execFileSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-t', '12',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '150', '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart', videoPath], { windowsHide: true, timeout: 20000 });
      await runPreviewPlaybackSmoke(page, fs.readFileSync(videoPath).toString('base64'));
      assert.deepStrictEqual(errors, []);
      console.log('hover warm-player reuse, playback buffering and same-source seeking smoke passed');
      return;
    }
    if (process.env.WAREHOUSE_LAYOUT_ONLY) {
      await runCompactLayoutSmoke(page);
      await runMediaDragSmoke(page);
      await runResultRelationsSmoke(page);
      assert.deepStrictEqual(errors, []);
      console.log('compact menus, right inspector, filters, navigation, original drag and theme comparison smoke passed');
      return;
    }
    if (process.env.WAREHOUSE_DRAG_ONLY) {
      await runMediaDragSmoke(page);
      assert.deepStrictEqual(errors, []);
      console.log('original drag, deduplication, missing file and library guards smoke passed');
      return;
    }
    if (process.env.WAREHOUSE_RELATIONS_ONLY) {
      await runResultRelationsSmoke(page);
      assert.deepStrictEqual(errors, []);
      console.log('result combination filters, membership and topic comparison browser smoke passed');
      return;
    }
    assert.strictEqual(await page.locator('#result-filter-menu #search-time').count(), 1);
    assert.strictEqual(await page.locator('#btn-visual-selected').count(), 0);
    await page.locator('#btn-settings').click();
    assert.strictEqual(await page.locator('#cfg-thumb-cache-count').inputValue(), '5000');
    assert.strictEqual(await page.locator('#cfg-thumb-cache-mb').inputValue(), '128');
    await page.locator('summary').filter({ hasText: '预览图缓存' }).click();
    await page.locator('#cfg-thumb-cache-count').fill('3000');
    await page.locator('#cfg-thumb-cache-mb').fill('96');
    await page.evaluate(() => {
      const configure = Search.configureThumbnailCache;
      window.__cacheSettingsApplied = [];
      Search.configureThumbnailCache = (cfg) => {
        window.__cacheSettingsApplied.push([cfg.thumbnailCacheMaxEntries, cfg.thumbnailCacheMaxMB]);
        configure(cfg);
      };
    });
    await page.locator('#tab-search').click();
    await page.locator('#cfg-visual-threshold').fill('0');
    await page.locator('#btn-save-settings').click();
    assert.deepStrictEqual(await page.evaluate(() => window.__cacheSettingsApplied), [[3000, 96]], '保存后立即应用缓存上限');
    assert.strictEqual(await page.evaluate(() => Config.get().visualThreshold), 0, '合法零阈值不被默认值覆盖');
    await page.locator('#btn-settings').click();
    assert.strictEqual(await page.locator('#cfg-thumb-cache-count').inputValue(), '3000');
    assert.strictEqual(await page.locator('#cfg-thumb-cache-mb').inputValue(), '96');
    await page.locator('#tab-general').click();
    await page.locator('#cfg-thumb-cache-count').fill('1000');
    await page.locator('#cfg-thumb-cache-mb').fill('32');
    await page.locator('#tab-search').click();
    await page.locator('#cfg-visual-threshold').fill('40');
    await page.evaluate(() => { window.__writeFail = true; });
    await page.locator('#btn-save-settings').click();
    assert.strictEqual(await page.evaluate(() => Config.get().visualThreshold), 0, '写失败保留内存');
    assert.deepStrictEqual(await page.evaluate(() => window.__cacheSettingsApplied), [[3000, 96]], '写失败不能改变运行中的缓存上限');
    assert.strictEqual(await page.evaluate(() => document.getElementById('settings-dialog').open), true);
    assert((await page.locator('#settings-error').textContent()).includes('保存配置失败'));
    await page.evaluate(() => { window.__writeFail = false; });
    await page.locator('#btn-save-settings').click();
    assert.strictEqual(await page.evaluate(() => Config.get().visualThreshold), 40);
    assert.deepStrictEqual(await page.evaluate(() => window.__cacheSettingsApplied), [[3000, 96], [1000, 32]]);
    if (process.env.WAREHOUSE_SETTINGS_ONLY) {
      await page.evaluate(() => {
        Config.save({ modelName: 'custom-embedding' });
        Api.listModels = () => new Promise((resolve) => { window.__resolveModels = resolve; });
      });
      await page.locator('#btn-settings').click();
      assert.strictEqual(await page.locator('#cfg-model').inputValue(), 'custom-embedding', '等待服务响应时保留当前模型');
      await page.locator('#cfg-model').selectOption('qihoo360-fg-clip2-base');
      await page.evaluate(() => window.__resolveModels([{ name: 'custom-embedding' }]));
      await page.waitForFunction(() => document.querySelector('#cfg-model').options.length === 2);
      assert.strictEqual(await page.locator('#cfg-model').inputValue(), 'qihoo360-fg-clip2-base', '迟到响应不能覆盖用户选择');
      await page.locator('#tab-general').click();
      await page.locator('#cfg-thumb-cache-count').fill('5000');
      await page.locator('#cfg-thumb-cache-mb').fill('128');
      await page.locator('#cfg-thumb-cache-count').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(os.tmpdir(), 'eagle-thumbnail-cache-settings.png') });
      assert.deepStrictEqual(errors, []);
      console.log('thumbnail cache settings defaults, save, persistence and write-failure guards smoke passed');
      return;
    }
    await page.locator('#query').fill('城市夜景');
    await revealControl(page, '#search-time');
    await page.locator('#search-time').selectOption('6');
    await page.locator('#btn-search').click();
    // 新搜索按全库请求全部返回；近半年筛选在本地只显示夹具中 6 个月内导入素材的片段。
    await page.waitForFunction(() => {
      const returned = window.__lastSearchMatches || [];
      const since = Date.now() - 183 * 86400000;
      const recent = returned.filter((m) => window.__items.find((item) => item.filePath === m.video_path)?.importedAt >= since);
      return returned.length > recent.length && recent.length > 0
        && Search.getRawMatches().length === returned.length && Search.getAllMatches().length === recent.length;
    });
    assert(await page.locator('#btn-selection-tag').isDisabled());
    await closeCompactMenus(page);
    await page.locator('#results .card').nth(0).click();
    await closeCompactMenus(page);
    await page.locator('#results .card').nth(1).click({ modifiers: ['Control'] });
    assert((await page.locator('#selection-count').textContent()).includes('2 个片段 / 1 个素材'));
    await revealControl(page, '#btn-clear-selection');
    await page.locator('#btn-clear-selection').click();
    assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null);
    assert.strictEqual(await page.locator('#results .card.selected, #results .pick:checked').count(), 0);
    assert(await page.locator('#btn-clear-selection').isDisabled());
    assert(await page.locator('#btn-selection-tag').isDisabled());
    assert(await page.locator('#btn-selection-folder').isDisabled());
    await closeCompactMenus(page);
    await page.locator('#results .card').nth(0).click();
    await closeCompactMenus(page);
    await page.locator('#results .card').nth(1).click({ modifiers: ['Control'] });
    await page.locator('#query').fill('尚未执行的搜索');
    await revealControl(page, '#btn-selection-tag');
    await page.locator('#btn-selection-tag').click();
    assert.strictEqual(await page.locator('#organize-name').inputValue(), '城市夜景');
    await page.locator('#organize-cancel').click();
    assert.deepStrictEqual(await page.evaluate(() => window.__saves), []);
    await revealControl(page, '#btn-selection-tag');
    await page.locator('#btn-selection-tag').click();
    await page.locator('#organize-name').fill('夜景收藏');
    await page.evaluate(() => { window.__organizeFail = true; });
    await page.locator('#organize-submit').click();
    await page.waitForFunction(() => document.getElementById('organize-status').textContent.includes('失败 1 个'));
    assert.strictEqual(await page.locator('#organize-submit').textContent(), '仅重试失败项');
    await page.evaluate(() => { window.__organizeFail = false; });
    await page.locator('#organize-submit').click();
    await page.waitForFunction(() => document.getElementById('organize-status').textContent.includes('成功 1 个'));
    assert.deepStrictEqual(await page.evaluate(() => window.__items[0].tags), ['原标签', '夜景收藏']);
    assert.deepStrictEqual(await page.evaluate(() => window.__saves), ['a']);
    await page.locator('#organize-cancel').click();
    await revealControl(page, '#btn-selection-folder');
    await page.locator('#btn-selection-folder').click();
    assert.strictEqual(await page.locator('#organize-name').inputValue(), '城市夜景');
    await page.locator('#organize-name').fill('夜景素材');
    await page.locator('#organize-submit').click();
    await page.waitForFunction(() => document.getElementById('organize-status').textContent.includes('成功 1 个'));
    assert.deepStrictEqual(await page.evaluate(() => window.__createdFolders.map((f) => f.name)), ['夜景素材']);
    assert.deepStrictEqual(await page.evaluate(() => window.__items[0].folders), ['parent', 'created-0']);
    await page.locator('#organize-cancel').click();
    await page.locator('#query').fill('城市夜景');
    await revealControl(page, '#view-min-dur');
    await page.locator('#view-min-dur').fill('3');
    await revealControl(page, '#view-min-dur');
    await page.locator('#view-min-dur').dispatchEvent('change');
    assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 70);
    assert((await page.locator('#results .card').count()) < 70, '测试必须覆盖未加载到 DOM 的结果');
    // 阈值现为本地显示筛选，保存新主题时写入当前阈值（模拟分数均为 20）。
    await revealControl(page, '#threshold');
    await page.locator('#threshold').fill('15');
    await page.locator('#threshold').dispatchEvent('input');
    await closeCompactMenus(page);
    await page.locator('#btn-save-results').click();
    await page.locator('#entry-name').fill('城市夜景精选');
    await page.locator('#entry-submit').click();
    await page.waitForFunction(() => document.body.dataset.topic === 'true');
    await closeCompactMenus(page);
    await page.locator('#results .card .pick').first().check();
    await revealControl(page, '#btn-selection-tag');
    await page.locator('#btn-selection-tag').click();
    assert.strictEqual(await page.locator('#organize-name').inputValue(), '城市夜景精选');
    await page.locator('#organize-cancel').click();
    const saved = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[0]);
    assert.strictEqual(saved.matches.length, 70);
    assert.strictEqual(saved.recipe.config.threshold, 15, '保存新主题时记录当前显示阈值');
    assert.strictEqual(saved.recipe.time.mode, '6');
    await page.locator('#topic-back').click();
    await page.locator('#warehouse-categories').click();
    await page.locator('#category-name').fill('风景');
    await page.locator('#warehouse-category-form button[type=submit]').click();
    await page.locator('#category-close').click();
    await page.locator('.warehouse-card-actions').first().getByRole('button', { name: '编辑', exact: true }).click();
    await page.locator('#entry-name').fill('城市与夜景');
    const cat = await page.locator('#entry-category .category-picker-option').filter({ hasText: '风景' }).getAttribute('data-category-id');
    await page.locator('#entry-category').getByRole('button', { name: '风景', exact: true }).click();
    await page.locator('#entry-submit').click();
    await page.waitForFunction(() => !document.getElementById('warehouse-editor').open);
    assert.strictEqual(await page.evaluate(() => window.__requests.length), 1, '重命名和移动分类不得重新搜索');
    await page.locator('#warehouse-category').selectOption(cat);
    await page.locator('#warehouse-query').fill('城市');
    assert.strictEqual(await page.locator('.warehouse-card').count(), 1);
    const dimensions = await page.locator('.warehouse-card').boundingBox();
    assert(dimensions.height > 200 && dimensions.width > 200);
    await page.locator('.warehouse-card-open').click();
    await page.evaluate(() => { window.__round = 1; SearchCache.clear(); });
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-dialog').waitFor();
    assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 70, '确认前保留原结果');
    const beforeCancel = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[0]);
    await page.locator('#topic-changes-cancel').click();
    assert.deepStrictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[0]), beforeCancel);
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => Search.getAllMatches().length === 71);
    assert.strictEqual(await page.locator('#topic-only-new, #topic-cover-hint').count(), 0);
    const topicMeta = await page.locator('#topic-meta').textContent();
    assert(!topicMeta.includes('未分类') && !topicMeta.includes('本次新增'));
    const topicBox = await page.locator('#warehouse-topic').boundingBox();
    assert(topicBox.height < 90, '主题栏不应被说明文字撑高');
    await page.locator('#topic-back').click();
    await page.locator('.warehouse-card-open').click();
    assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 71);
    const beforeFailure = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[0]);
    await page.evaluate(() => { window.__fail = true; SearchCache.clear(); });
    await page.locator('#topic-update').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('模拟搜索失败'));
    assert.deepStrictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[0]), beforeFailure);
    await page.evaluate(() => { window.__fail = false; window.__writeFail = true; });
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => document.getElementById('topic-changes-error')?.textContent.includes('模拟写盘失败'));
    assert.deepStrictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[0]), beforeFailure);
    const requestsBeforeRetry = await page.evaluate(() => window.__requests.length);
    await page.evaluate(() => { window.__writeFail = false; });
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => !document.getElementById('topic-changes-dialog'));
    assert.strictEqual(await page.evaluate(() => window.__requests.length), requestsBeforeRetry, '重试写入不重新搜索');
    await revealControl(page, '#topic-edit');
    await page.locator('#topic-edit').click();
    await page.locator('#entry-threshold').fill('18');
    await page.locator('#entry-scope').selectOption('folders');
    await page.locator('#entry-folders input[value=parent]').check();
    await page.locator('#entry-submit').click();
    await page.locator('#topic-changes-dialog').waitFor();
    await page.keyboard.press('Escape');
    assert.strictEqual(await page.locator('#warehouse-editor').evaluate((element) => element.open), true, '取消预览保留条件编辑器');
    assert.strictEqual(await page.locator('#entry-threshold').inputValue(), '18');
    await page.locator('#entry-submit').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => !document.getElementById('warehouse-editor').open);
    const lastBody = await page.evaluate(() => window.__requests.at(-1).body);
    assert.strictEqual(lastBody.threshold, 18);
    assert.deepStrictEqual(lastBody.allowed_video_paths.sort(), ['d:\\fixture\\a.mp4', 'd:\\fixture\\c.mp4']);
    await page.evaluate(() => { window.__round = 2; SearchCache.clear(); });
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-dialog').waitFor();
    assert((await page.locator('#topic-changes-dialog').textContent()).includes('→ 0 个片段'));
    const disappeared = page.locator('#topic-changes-dialog details').filter({ has: page.locator('summary', { hasText: '消失' }) });
    await disappeared.locator('summary').click();
    await page.waitForFunction(() => document.querySelectorAll('#topic-changes-dialog details[open] > div > p').length === 50);
    await disappeared.getByRole('button', { name: '显示更多' }).click();
    assert.strictEqual(await disappeared.locator('div > p').count(), await page.evaluate(() => Search.getRawMatches().length), '变化列表分批展示完整片段');
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => document.getElementById('topic-meta').textContent.includes('0 个素材 / 0 个片段'));
    assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[0].matches.length), 0);
    // 单帧视觉查询保存固定截图；卡片只打开预览，不立即提交片段搜索。
    await page.locator('#topic-search').click();
    await page.evaluate(() => { window.__round = 0; SearchCache.clear(); });
    await page.locator('#btn-search').click();
    await page.waitForFunction(() => Search.getRawMatches().length > 0 && !Search.isBusy());
    await page.locator('#results .card').first().hover();
    const beforeSelectFrame = await page.evaluate(() => window.__requests.length);
    await closeCompactMenus(page);
    await page.locator('#results .similar-btn').first().click();
    assert.strictEqual(await page.evaluate(() => window.__requests.length), beforeSelectFrame, '选帧入口不立即搜索');
    await page.evaluate(() => {
      window.__originalCaptureFrame = Search.captureFrame;
      Search.captureFrame = async () => ({ dataUrl: 'data:image/jpeg;base64,fixture-single-frame',
        frame: 12, fps: 25, videoPath: 'D:/fixture/a.mp4', videoName: 'a' });
    });
    await page.locator('#btn-frame-visual').click();
    await page.waitForFunction(() => Search.getRecipe()?.kind === 'visual');
    await page.evaluate(() => { Search.captureFrame = window.__originalCaptureFrame; });
    await page.locator('#btn-save-results').click();
    await page.locator('#entry-name').fill('视觉参考');
    await page.locator('#entry-submit').click();
    await page.waitForFunction(() => document.getElementById('topic-name').textContent === '视觉参考');
    assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries[1].recipe.payload.source_frame), 12);
    await page.evaluate(() => { SearchCache.clear(); });
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('更新完成'));
    assert((await page.evaluate(() => window.__requests.at(-1).url)).endsWith('/search_visual'));
    assert.strictEqual(await page.evaluate(() => window.__requests.at(-1).body.source_video_path), 'D:/fixture/a.mp4');
    assert.strictEqual(await page.evaluate(() => window.__requests.at(-1).body.image_base64), 'data:image/jpeg;base64,fixture-single-frame');
    assert.strictEqual(await page.evaluate(() => window.__requests.at(-1).body.scene_aggregation), 'max');
    const requestsBeforeMissingSource = await page.evaluate(() => window.__requests.length);
    await page.evaluate(() => { window.__sourceMissing = true; });
    const missingLegacy = await page.evaluate(async () => {
      const recipe = { ...Search.getRecipe(), sourceItemId: 'a', payload: { video_path: 'D:/fixture/a.mp4', start_frame: 5, end_frame: 105 } };
      try { await Search.replay(recipe); return ''; } catch (error) { return error.message; }
    });
    assert(missingLegacy.includes('查询来源素材已失效'));
    assert.strictEqual(await page.evaluate(() => window.__requests.length), requestsBeforeMissingSource);
    await page.evaluate(() => { window.__sourceMissing = false; });
    // 混合查询和剪贴板图片保存后，也能按原查询种类重放。
    await page.locator('#topic-search').click();
    await page.evaluate(async () => {
      await Search.runHybrid('混合查询', { video_path: 'D:/fixture/a.mp4', start_frame: 5, end_frame: 105 }, await SearchRecipe.currentContext(), 14);
    });
    await page.locator('#btn-save-results').click();
    await page.locator('#entry-name').fill('混合主题');
    await page.locator('#entry-submit').click();
    await page.waitForFunction(() => document.getElementById('topic-name').textContent === '混合主题');
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('更新完成'));
    assert((await page.evaluate(() => window.__requests.at(-1).url)).endsWith('/search_hybrid'));
    assert.strictEqual(await page.evaluate(() => window.__requests.at(-1).body.text_threshold), 14);
    await page.locator('#topic-search').click();
    await page.evaluate(async () => {
      await Search.runVisual({ image_base64: 'fixture-image-bytes' }, await SearchRecipe.currentContext(), '图片查询');
    });
    await page.locator('#btn-save-results').click();
    await page.locator('#entry-name').fill('图片主题');
    await page.locator('#entry-submit').click();
    await page.waitForFunction(() => document.getElementById('topic-name').textContent === '图片主题');
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('更新完成'));
    assert.strictEqual(await page.evaluate(() => window.__requests.at(-1).body.image_base64), 'fixture-image-bytes');
    await page.evaluate(() => {
      SearchCache.clear();
      window.__delayNext = true;
      window.__pendingSearch = Search.replay(Search.getRecipe());
    });
    await page.waitForFunction(() => typeof window.__releaseSearch === 'function');
    assert.strictEqual(await page.evaluate(() => Search.isBusy()), true);
    assert.strictEqual(await page.evaluate(async () => (await Search.run('不应并发', 11, await SearchRecipe.currentContext())).ok), false);
    assert.strictEqual(await page.evaluate(async () => {
      try { await Search.loadResults([], '不应覆盖'); return false; } catch { return true; }
    }), true);
    await page.evaluate(async () => { window.__releaseSearch(); await window.__pendingSearch; });
    assert.strictEqual(await page.evaluate(() => Search.isBusy()), false);

    // 时间筛选只出现在主题内：离线可用、零搜索请求、零写盘。
    await page.locator('#topic-back').click();
    await page.locator('#warehouse-query').fill('');
    await page.locator('#warehouse-category').selectOption('*');
    const imageCard = page.locator('.warehouse-card').filter({ has: page.getByRole('heading', { name: '图片主题', exact: true }) });
    assert.strictEqual(await page.locator('.warehouse-card select').count(), 0);
    assert.strictEqual(await page.locator('#btn-export, #btn-tag, #btn-shot-tag, #btn-select-all-results, #cfg-export-mode').count(), 0);
    await imageCard.getByRole('button', { name: '打开主题 图片主题', exact: true }).click();
    await page.waitForFunction(() => document.body.dataset.page === 'search');
    const timeFilter = page.locator('#topic-time-filter');
    await revealControl(page, '#topic-time-filter select');
    const visibleBeforeTimeFilter = await page.evaluate(() => Search.getAllMatches().length);
    const beforeFilter = await page.evaluate(() => ({ requests: window.__requests.length,
      files: JSON.stringify([...window.__files]),
      entry: ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题') }));
    await page.evaluate(() => { window.__fail = true; });
    await timeFilter.locator('.warehouse-time-select').selectOption('custom');
    await timeFilter.getByLabel('开始日期', { exact: true }).fill('2026-09-06');
    await timeFilter.getByLabel('结束日期', { exact: true }).fill('2026-09-05');
    await timeFilter.getByLabel('结束日期', { exact: true }).blur();
    assert((await timeFilter.locator('.warehouse-time-control small').textContent()).includes('开始日期不能晚于'));
    const dates = await page.evaluate(() => {
      const format = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      const today = new Date(); const start = new Date(); start.setDate(start.getDate() - 2);
      return { start: format(start), end: format(today) };
    });
    await timeFilter.getByLabel('开始日期', { exact: true }).fill(dates.start);
    await timeFilter.getByLabel('结束日期', { exact: true }).fill(dates.end);
    await timeFilter.getByLabel('结束日期', { exact: true }).blur();
    assert.strictEqual(await page.locator('#topic-time-filter select').inputValue(), 'custom');
    await page.locator('#topic-time-filter').getByLabel('开始日期', { exact: true }).fill('2000-01-01');
    await page.locator('#topic-time-filter').getByLabel('结束日期', { exact: true }).fill('2000-01-02');
    await page.locator('#topic-time-filter').getByLabel('结束日期', { exact: true }).blur();
    assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 0);
    assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), beforeFilter.entry.matches.length);
    await page.locator('#topic-time-filter select').selectOption('all');
    assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), visibleBeforeTimeFilter,
      '清除时间筛选恢复原展示，仍保留主题的最短时长过滤');
    assert.deepStrictEqual(await page.evaluate(() => ({ requests: window.__requests.length,
      files: JSON.stringify([...window.__files]),
      entry: ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题') })), beforeFilter);
    await page.locator('#topic-time-filter select').selectOption('custom');
    await page.locator('#topic-time-filter').getByLabel('开始日期', { exact: true }).fill(dates.start);
    await page.locator('#topic-time-filter').getByLabel('结束日期', { exact: true }).fill(dates.end);
    await page.locator('#topic-time-filter').getByLabel('结束日期', { exact: true }).blur();
    await page.evaluate(() => { window.__fail = false; });

    // 实际编码的小视频验证暂停、逐帧和画布截图；不会读取用户素材。
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-warehouse-media-'));
    const fixturePath = path.join(fixtureDir, 'frames.mp4');
    execFileSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-t', '2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', fixturePath],
    { windowsHide: true, timeout: 15000 });
    await page.evaluate((base64) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      window.__fixtureVideo = new Blob([bytes], { type: 'video/mp4' });
      window.__items[0].fileURL = URL.createObjectURL(window.__fixtureVideo);
    }, fs.readFileSync(fixturePath).toString('base64'));
    await closeCompactMenus(page);
    await page.locator('#results .card').first().dblclick();
    await page.waitForFunction(() => {
      const video = document.getElementById('preview-video');
      return video.readyState >= 2 && !video.seeking && !video.error;
    });
    await page.evaluate(async () => {
      const video = document.getElementById('preview-video'); video.pause();
      const seek = (time) => new Promise((resolve) => { video.addEventListener('seeked', resolve, { once: true }); video.currentTime = time; });
      if (!Number.isFinite(video.duration)) await seek(100000);
      await seek(0.48);
    });
    assert(!(await page.locator('#preview-cover-actions').evaluate((node) => node.classList.contains('hidden'))), '主题内「⋯」提供封面写入');
    const beforeLayoutSwitch = await page.evaluate(() => {
      window.__previewBeforeSwitch = document.getElementById('preview-video');
      const video = window.__previewBeforeSwitch;
      return { src: video.src, time: video.currentTime, paused: video.paused, requests: window.__requests.length };
    });
    await selectPreviewLayout(page, 'top');
    assert(await page.locator('#preview-panel').isVisible());
    await selectPreviewLayout(page, 'sidebar');
    const afterLayoutSwitch = await page.evaluate(() => {
      const video = document.getElementById('preview-video');
      return { src: video.src, time: video.currentTime, paused: video.paused, requests: window.__requests.length,
        same: video === window.__previewBeforeSwitch };
    });
    assert(afterLayoutSwitch.same, '切换布局复用同一播放器');
    assert.deepStrictEqual({ src: afterLayoutSwitch.src, time: afterLayoutSwitch.time,
      paused: afterLayoutSwitch.paused, requests: afterLayoutSwitch.requests }, beforeLayoutSwitch,
    '真实解码画面的暂停、时间与源地址不变，不重新搜索');
    assert.strictEqual(await page.locator('#btn-describe, #btn-purify').count(), 0);
    assert.strictEqual(await page.locator('#preview-status').textContent(), '', '原生预览成功后不显示就绪提示');
    assert(!(await page.locator('#preview-status').isVisible()), '空提示不能继续占用预览宽度');
    for (const width of [1100, 800]) {
      await page.setViewportSize({ width, height: 740 });
      const buttons = await page.locator('.preview-actions button').evaluateAll((nodes) => nodes.map((button) => {
        const rect = button.getBoundingClientRect();
        return { top: rect.top, height: rect.height, nowrap: getComputedStyle(button).whiteSpace };
      }));
      assert(buttons.every((button) => button.height < 40), '右侧按钮允许分行排列，文字不折行');
      assert(buttons.every((button) => button.nowrap === 'nowrap' && button.height < 40), '按钮文字不能折行');
      const frameButtons = await page.locator('.preview-frame-actions button').evaluateAll((nodes) => nodes.map((button) => {
        const rect = button.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, nowrap: getComputedStyle(button).whiteSpace };
      }));
      assert.strictEqual(frameButtons.length, 2, '上一帧和下一帧应独立成行');
      assert(frameButtons.every((button) => button.bottom <= buttons[0].top && button.nowrap === 'nowrap'),
        '逐帧按钮应位于其他操作上一行且文字不折行');
      assert(Math.abs(frameButtons[0].top - frameButtons[1].top) < 1, '两个逐帧按钮应处于同一行');
      if (process.env.PREVIEW_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.PREVIEW_SCREENSHOT_DIR, `preview-${width}.png`) });
    }
    await page.setViewportSize({ width: 1100, height: 740 });
    await page.locator('#btn-cover-next-frame').click();
    await page.waitForFunction(() => !document.getElementById('preview-video').seeking);
    assert.strictEqual(await page.evaluate(() => document.getElementById('preview-video').paused), true, '逐帧操作不能自动恢复播放');
    const selectedFrame = await page.evaluate(() => Math.round(document.getElementById('preview-video').currentTime * 25));
    const beforeCover = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题'));
    await page.locator('#preview-more-menu > summary').click();
    assert(await page.locator('#btn-preview-topic-remove').isVisible(), '主题内「⋯」提供从主题移除');
    await page.locator('#btn-set-topic-cover').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('已将当前画面设为'));
    const afterCover = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题'));
    assert.strictEqual(afterCover.cover.frame, selectedFrame);
    assert.strictEqual(afterCover.updatedAt, beforeCover.updatedAt);
    assert(afterCover.cover.dataUrl.startsWith('data:image/jpeg;base64,'));
    assert.deepStrictEqual(afterCover.matches, beforeCover.matches);
    await page.evaluate(() => { window.__writeFail = true; });
    await page.locator('#preview-more-menu > summary').click();
    await page.locator('#btn-set-topic-cover').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('模拟写盘失败'));
    assert.deepStrictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题').cover), afterCover.cover);
    await page.evaluate(() => { window.__writeFail = false; });
    await page.locator('#topic-back').click();
    assert.strictEqual(await imageCard.locator('select').count(), 0);
    await page.waitForFunction(() => [...document.querySelectorAll('.warehouse-card')].find((card) => card.querySelector('h2').textContent === '图片主题')?.querySelector('.warehouse-cover img')?.src.startsWith('data:image/jpeg;'));
    await imageCard.getByRole('button', { name: '选封面', exact: true }).click();
    assert.strictEqual(await page.locator('#topic-time-filter select').inputValue(), 'custom');
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('更新完成'));
    assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题').cover.dataUrl), afterCover.cover.dataUrl);
    assert.deepStrictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题').recipe.time), beforeFilter.entry.recipe.time, '更新仍使用原搜索条件，不使用临时筛选时间');
    await revealControl(page, '#topic-reset-cover');
    await page.locator('#topic-reset-cover').click();
    assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries.find((entry) => entry.name === '图片主题').cover), undefined);
    // 普通结果支持精确选帧；视觉与文字入口都使用实际解码的固定 JPEG。
    await page.locator('#topic-search').click();
    await revealControl(page, '#search-time');
    await page.locator('#search-time').selectOption('all');
    await page.locator('#query').fill('单帧操作测试');
    await page.locator('#btn-search').click();
    await page.waitForFunction(() => Search.getLastQuery() === '单帧操作测试' && !Search.isBusy());
    const openFixtureFrame = async (time) => {
      await closeCompactMenus(page);
      await page.locator('#results .card').first().dblclick();
      await page.waitForFunction(() => {
        const video = document.getElementById('preview-video');
        // readyState 可能仍来自上次媒体；等待本次预览初次定位/播放处理完成。
        return document.getElementById('preview-panel').dataset.state === 'ready'
          && video.readyState >= 2 && !video.seeking && !video.error;
      });
      await page.evaluate(async (target) => {
        const video = document.getElementById('preview-video'); video.pause();
        if (Math.abs(video.currentTime - target) > 0.001) {
          await new Promise((resolve) => { video.addEventListener('seeked', resolve, { once: true }); video.currentTime = target; });
        }
        video.pause();
      }, time);
      assert.strictEqual(await page.evaluate(() => document.getElementById('preview-video').paused), true,
        '选帧fixture须在初次预览定位之后稳定暂停');
      assert.strictEqual(await page.evaluate(() => Math.round(document.getElementById('preview-video').currentTime * 25)),
        Math.round(time * 25), '选帧fixture精确保持目标帧');
    };
    await openFixtureFrame(0.4);
    assert(await page.locator('#btn-cover-prev-frame').isVisible(), '普通结果也可回退一帧');
    assert(await page.locator('#btn-cover-next-frame').isVisible(), '普通结果也可前进一帧');
    assert(await page.locator('#preview-cover-actions').evaluate((node) => node.classList.contains('hidden')), '普通结果不展示主题封面写入');
    const frameOne = await page.evaluate(async () => Search.captureFrame());
    const visualRequestCount = await page.evaluate(() => window.__requests.length);
    await page.locator('#btn-frame-visual').click();
    await page.waitForFunction(() => Search.getRecipe()?.kind === 'visual' && !FrameSearch.isBusy());
    assert.strictEqual(await page.evaluate(() => window.__requests.length), visualRequestCount + 1);
    const visualOne = await page.evaluate(() => window.__requests.at(-1).body);
    assert.strictEqual(visualOne.image_base64, frameOne.dataUrl);
    assert.strictEqual(visualOne.source_frame, frameOne.frame);
    assert.strictEqual(visualOne.source_video_path, frameOne.videoPath);
    assert.strictEqual(visualOne.source_fps, frameOne.fps);
    assert.strictEqual(visualOne.scene_aggregation, 'max');
    assert.strictEqual(visualOne.start_frame, undefined, '单帧入口不提交原片段范围');
    assert(await page.locator('#frame-query-reference').isVisible());
    assert.strictEqual(await page.locator('#frame-query-image').getAttribute('src'), frameOne.dataUrl);
    await openFixtureFrame(0.8);
    const frameTwo = await page.evaluate(async () => Search.captureFrame());
    assert.notStrictEqual(frameTwo.dataUrl, frameOne.dataUrl, '实际不同帧必须产生不同图片');
    await page.locator('#btn-frame-visual').click();
    await page.waitForFunction(() => Search.getRecipe()?.payload?.source_frame === 20 && !FrameSearch.isBusy());
    assert.strictEqual(await page.evaluate(() => window.__requests.length), visualRequestCount + 2,
      '同视频不同帧不得命中上一帧缓存');
    assert.strictEqual(await page.evaluate(() => window.__requests.at(-1).body.image_base64), frameTwo.dataUrl);
    // 历史单帧文字主题仍可重放；当前界面不再提供生成文字入口。
    await page.evaluate(async (frame) => {
      await Search.runFrameText('edited frame description', { image_base64: frame.dataUrl,
        source_frame: frame.frame, source_fps: frame.fps, source_video_path: frame.videoPath,
        source_name: frame.videoName }, await SearchRecipe.currentContext(), 18);
    }, frameTwo);
    await page.locator('#btn-save-results').click();
    await page.locator('#entry-name').fill('单帧文字主题');
    await page.locator('#entry-submit').click();
    await page.waitForFunction(() => document.getElementById('topic-name').textContent === '单帧文字主题');
    const describedCount = await page.evaluate(() => window.__describeRequests.length);
    await page.locator('#topic-update').click();
    await page.locator('#topic-changes-apply').click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('更新完成'));
    assert.strictEqual(await page.evaluate(() => window.__describeRequests.length), describedCount, '文字主题重放不重复生成描述');
    assert.strictEqual(await page.evaluate(() => Search.getRecipe().payload.image_base64), frameTwo.dataUrl);
    await page.locator('#topic-search').click();
    await page.evaluate(() => Warehouse.open());
    // 至少三排卡片：单排卡片无法复现限高网格把文字和按钮裁掉的问题。
    await page.evaluate(() => {
      const store = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
      const sample = store.list().entries.find((entry) => entry.matches.length);
      for (const name of ['窗前人物', '雨中的城市街道与远处灯光', '牵手', '烟花', '风景']) {
        store.add({ name, categoryId: '', recipe: sample.recipe, view: sample.view, matches: sample.matches });
      }
    });
    await page.evaluate(() => Warehouse.open());
    await page.locator('#warehouse-query').fill('');
    await page.locator('#warehouse-category').selectOption('*');
    for (const width of [800, 1100]) {
      await page.setViewportSize({ width, height: 720 });
      assert(await page.locator('.warehouse-card').first().isVisible());
      assert.strictEqual(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      const layout = await page.locator('.warehouse-card').evaluateAll((cards) => cards.map((card) => {
        const rect = card.getBoundingClientRect();
        const actions = card.querySelector('.warehouse-card-actions').getBoundingClientRect();
        const title = card.querySelector('h2').getBoundingClientRect();
        return { height: rect.height, bottom: rect.bottom, actionsBottom: actions.bottom, titleBottom: title.bottom };
      }));
      assert(layout.every((card) => card.actionsBottom <= card.bottom && card.titleBottom <= card.bottom),
        `仓库卡片内容被裁切：${JSON.stringify(layout)}`);
    }
    // 按当前筛选/排序选择；选择不替换 DOM、封面，也不引入搜索或写盘。
    await page.evaluate(() => {
      const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
      const sample = archive.list().entries[0];
      const names = ['批次测试可见 A', '批次测试隐藏 X', '批次测试可见 B', '批次测试隐藏 Y', '批次测试可见 C'];
      names.forEach((name, i) => {
        const entry = archive.add({ name, categoryId: '', recipe: sample.recipe, view: sample.view, matches: [] });
        archive.replace({ ...entry, updatedAt: `2025-01-0${5 - i}T00:00:00.000Z` }, entry.updatedAt);
      });
    });
    await page.evaluate(() => Warehouse.open());
    await page.locator('#warehouse-query').fill('批次测试可见');
    await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 3);
    assert.deepStrictEqual(await page.locator('.warehouse-card h2').allTextContents(),
      ['批次测试可见 A', '批次测试可见 B', '批次测试可见 C']);
    const selectionBefore = await page.evaluate(() => {
      window.__firstWarehouseCard = document.querySelector('.warehouse-card');
      return { files: JSON.stringify([...window.__files]), requests: window.__requests.length };
    });
    await page.locator('.warehouse-card-open').first().click({ modifiers: ['Control'] });
    await page.locator('.warehouse-card-open').last().click({ modifiers: ['Shift'] });
    assert.strictEqual(await page.locator('.warehouse-card.selected').count(), 3);
    assert.strictEqual(await page.locator('#warehouse-selection-count').textContent(), '已选择 3 个主题');
    assert.strictEqual(await page.evaluate(() => window.__firstWarehouseCard === document.querySelector('.warehouse-card')), true);
    assert.deepStrictEqual(await page.evaluate(() => ({ files: JSON.stringify([...window.__files]), requests: window.__requests.length })), selectionBefore);
    assert.strictEqual(await page.locator('.warehouse-card-open[aria-pressed="true"]').count(), 3);
    await page.locator('#warehouse-query').fill('批次测试可见 B');
    await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 1);
    assert.strictEqual(await page.locator('#warehouse-selection-count').textContent(), '已选择 1 个主题');
    await page.locator('#warehouse-query').fill('批次测试可见');
    await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 3);
    await page.locator('.warehouse-card-open').first().click({ modifiers: ['Control'] });
    await page.locator('.warehouse-card-open').last().click({ modifiers: ['Shift'] });
    // 右键菜单保持单例，在视口中，Escape 返回到触发卡片。
    await page.locator('.warehouse-card-open').last().click({ button: 'right' });
    await page.locator('.warehouse-card-open').last().dispatchEvent('contextmenu', { clientX: 1098, clientY: 718 });
    assert.strictEqual(await page.locator('.warehouse-context-menu').count(), 1);
    const menuBox = await page.locator('.warehouse-context-menu').boundingBox();
    assert(menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 1100 && menuBox.y + menuBox.height <= 720);
    await page.keyboard.press('Escape');
    assert.strictEqual(await page.locator('.warehouse-context-menu').count(), 0);
    assert.strictEqual(await page.locator('.warehouse-card-open').last().evaluate((button) => button === document.activeElement), true);
    // 全失败保留对话框、原选择与名称/错误明细；成功重试才清空。
    await openWarehouseBatchMenu(page);
    const batchDialog = page.locator('.warehouse-batch-dialog');
    await batchDialog.locator(`[data-category-id="${cat}"]`).click();
    await page.evaluate(() => { window.__writeFail = true; });
    await batchDialog.getByRole('button', { name: '确认', exact: true }).click();
    assert(await batchDialog.isVisible());
    assert((await batchDialog.locator('.warehouse-batch-status').textContent()).includes('失败 3 个'));
    assert((await batchDialog.locator('.warehouse-batch-status').textContent()).includes('模拟写盘失败'));
    assert.strictEqual(await page.locator('.warehouse-card.selected').count(), 3);
    await page.evaluate(() => { window.__writeFail = false; });
    await batchDialog.getByRole('button', { name: '重试失败项', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.warehouse-batch-dialog'));
    assert.strictEqual(await batchDialog.count(), 0);
    assert.strictEqual(await page.locator('.warehouse-card.selected').count(), 0);
    // 部分失败只重试失败 ID，同一个确认中的分类保持固定。
    await page.locator('.warehouse-card-open').first().click({ modifiers: ['Control'] });
    await page.locator('.warehouse-card-open').last().click({ modifiers: ['Shift'] });
    await page.evaluate(() => {
      window.__originalArchiveOpen = ArchiveStore.open;
      window.__batchCalls = [];
      ArchiveStore.open = (...args) => {
        const archive = window.__originalArchiveOpen(...args);
        return { ...archive, setCategories: (requests, categoryId) => {
          window.__batchCalls.push(requests.map((request) => request.id));
          if (window.__batchCalls.length === 1) {
            const succeeded = archive.setCategories(requests.slice(0, 2), categoryId).results;
            return { results: [...succeeded, { id: requests[2].id, ok: false, error: '模拟暂时失败' }] };
          }
          return archive.setCategories(requests, categoryId);
        } };
      };
    });
    await openWarehouseBatchMenu(page);
    await batchDialog.getByRole('button', { name: '确认', exact: true }).click();
    assert.strictEqual(await page.locator('.warehouse-card.selected').count(), 1);
    assert.strictEqual(await batchDialog.locator('.category-picker-input').isDisabled(), true);
    await batchDialog.getByRole('button', { name: '重试失败项', exact: true }).click();
    assert.deepStrictEqual(await page.evaluate(() => window.__batchCalls.map((ids) => ids.length)), [3, 1]);
    await page.evaluate(() => { ArchiveStore.open = window.__originalArchiveOpen; });
    // 冲突不能以最新版本静默覆盖；需关闭、重新打开并再次确认。
    await page.locator('.warehouse-card-open').first().click({ modifiers: ['Control'] });
    await openWarehouseBatchMenu(page);
    await page.evaluate(() => {
      const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
      const entry = archive.list().entries.find((value) => value.name === '批次测试可见 A');
      archive.setCategory(entry.id, '', entry.updatedAt);
    });
    await batchDialog.getByRole('button', { name: '确认', exact: true }).click();
    assert(await batchDialog.getByRole('button', { name: '重试失败项', exact: true }).isDisabled());
    assert((await batchDialog.locator('.warehouse-batch-status').textContent()).includes('重新打开仓库'));
    assert.strictEqual(await page.locator('.warehouse-card.selected').count(), 1);
    await batchDialog.getByRole('button', { name: '取消', exact: true }).click();
    await page.evaluate(() => Warehouse.open());
    await openWarehouseBatchMenu(page);
    await batchDialog.getByRole('button', { name: '确认', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.warehouse-batch-dialog'));
    assert.strictEqual(await batchDialog.count(), 0);
    // 跨批完整范围选择，首批限制 DOM 数量；视图偏好可持久保存。
    await page.evaluate(() => {
      const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
      const sample = archive.list().entries[0];
      for (let i = 0; i < 130; i++) archive.add({ name: `分页测试 ${i}`, categoryId: '', recipe: sample.recipe, view: sample.view, matches: [] });
    });
    await page.locator('#warehouse-query').fill('分页测试');
    await page.evaluate(() => Warehouse.open());
    await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 60);
    await page.locator('.warehouse-card-open').first().click({ modifiers: ['Control'] });
    await page.locator('.warehouse-load-more').click();
    assert.strictEqual(await page.locator('.warehouse-card').count(), 120);
    await page.locator('.warehouse-card-open').last().click({ modifiers: ['Shift'] });
    assert.strictEqual(await page.locator('#warehouse-selection-count').textContent(), '已选择 120 个主题');
    await page.locator('.warehouse-load-more').click();
    assert.strictEqual(await page.locator('.warehouse-card').count(), 130);
    await page.locator('.warehouse-card-open').last().click({ modifiers: ['Shift'] });
    assert.strictEqual(await page.locator('.warehouse-card.selected').count(), 130);
    await page.locator('#warehouse-view-list').click();
    assert.strictEqual(await page.evaluate(() => localStorage.getItem('eagle-semantic-warehouse-view')), 'list');
    assert.strictEqual(await page.locator('#warehouse-grid').evaluate((grid) => grid.classList.contains('list-view')), true);
    assert.strictEqual(await page.locator('#warehouse-view-list').getAttribute('aria-pressed'), 'true');
    const preferencePage = await page.context().newPage();
    try {
      await preferencePage.route('**/*', (route) => route.fulfill({ status: 200, body: '' }));
      await preferencePage.goto('http://warehouse.fixture/');
      await preferencePage.setContent(html);
      for (const file of scripts.filter((file) => file === 'js/dom.js'
          || (file.startsWith('js/warehouse') && file !== 'js/warehouseNavigation.js'))) {
        await preferencePage.addScriptTag({ path: path.join(root, file) });
      }
      await preferencePage.evaluate(() => {
        window.Search = {};
        window.WarehouseNavigation = { init() {}, refresh() {} };
        Warehouse.init({});
      });
      assert.strictEqual(await preferencePage.locator('#warehouse-view-list').getAttribute('aria-pressed'), 'true',
        '新窗口初始化恢复条栏视图');
      await preferencePage.locator('#warehouse-view-card').click();
      assert.strictEqual(await preferencePage.evaluate(() => localStorage.getItem('eagle-semantic-warehouse-view')), 'card');
    } finally { await preferencePage.close(); }
    const blockedPreferencePage = await browser.newPage();
    try {
      await blockedPreferencePage.setContent(html);
      await blockedPreferencePage.evaluate(() => {
        Object.defineProperty(window, 'localStorage', { get: () => { throw new Error('偏好不可用'); } });
      });
      for (const file of scripts.filter((file) => file === 'js/dom.js'
          || (file.startsWith('js/warehouse') && file !== 'js/warehouseNavigation.js'))) {
        await blockedPreferencePage.addScriptTag({ path: path.join(root, file) });
      }
      await blockedPreferencePage.evaluate(() => {
        window.Search = {};
        window.WarehouseNavigation = { init() {}, refresh() {} };
        Warehouse.init({});
      });
      await blockedPreferencePage.locator('#warehouse-view-list').click();
      assert.strictEqual(await blockedPreferencePage.locator('#warehouse-view-list').getAttribute('aria-pressed'), 'true',
        '偏好存储不可用仍能切换视图');
    } finally { await blockedPreferencePage.close(); }
    await page.locator('#warehouse-view-card').click();
    assert.strictEqual(await page.evaluate(() => localStorage.getItem('eagle-semantic-warehouse-view')), 'card');
    await page.locator('#warehouse-query').fill('');
    await page.locator('#warehouse-category').selectOption('*');
    await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 60);
    // Opening warehouse topics must not replace the live search session.
    await page.locator('#topic-search').click();
    await revealControl(page, '#search-time');
    await page.locator('#search-time').selectOption('all');
    await page.locator('#query').fill('烟花');
    await page.locator('#btn-search').click();
    await page.waitForFunction(() => Search.getLastQuery() === '烟花' && !Search.isBusy());
    await revealControl(page, '#view-sort');
    await page.locator('#view-sort').selectOption('name');
    await revealControl(page, '#view-min-dur');
    await page.locator('#view-min-dur').fill('3');
    await revealControl(page, '#view-min-dur');
    await page.locator('#view-min-dur').dispatchEvent('change');
    await closeCompactMenus(page);
    await page.locator('#results .card').first().click({ button: 'right' });
    const liveSearch = await page.evaluate(() => ({
      query: Search.getLastQuery(), matches: Search.getRawMatches(), recipe: Search.getRecipe(),
      view: Search.getView(), selected: Search.getSelectedMatches(), requests: window.__requests.length,
    }));
    await page.evaluate(() => {
      const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
      for (const name of ['导航主题 A', '导航主题 B']) {
        const recipe = Search.getRecipe(); recipe.query = name;
        archive.add({ name, recipe, matches: Search.getRawMatches().slice(0, 1),
          view: { sortBy: 'dur', minDur: 0, grouped: false } });
      }
    });
    await page.locator('#btn-archives').click();
    await page.locator('#warehouse-query').fill('导航主题');
    const navCard = (name) => page.locator('.warehouse-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
    await navCard('导航主题 A').locator('.warehouse-card-open').click();
    assert.strictEqual(await page.locator('#query').inputValue(), '导航主题 A');
    await page.locator('#topic-back').click();
    await navCard('导航主题 B').locator('.warehouse-card-open').click();
    await revealControl(page, '#topic-time-filter select');
    await page.locator('#topic-time-filter select').selectOption('6');
    await page.locator('#topic-search').click();
    await page.waitForFunction(() => document.body.dataset.topic === 'false');
    assert.strictEqual(await page.locator('#query').inputValue(), '烟花', '新搜索恢复进入仓库前的搜索词');
    assert.strictEqual(await page.evaluate(() => Search.getLastQuery()), liveSearch.query);
    assert.deepStrictEqual(await page.evaluate(() => Search.getRawMatches()), liveSearch.matches);
    assert.deepStrictEqual(await page.evaluate(() => Search.getRecipe()), liveSearch.recipe);
    assert.deepStrictEqual(await page.evaluate(() => Search.getView()), liveSearch.view);
    assert.deepStrictEqual(await page.evaluate(() => Search.getSelectedMatches()), liveSearch.selected);
    assert.strictEqual(await page.locator('#view-sort').inputValue(), 'name');
    assert.strictEqual(await page.locator('#view-min-dur').inputValue(), '3');
    assert.strictEqual(await page.evaluate(() => window.__requests.length), liveSearch.requests, '返回不重新搜索');
    await page.locator('#query').fill('雪花');
    await page.locator('#btn-search').click();
    await page.waitForFunction(() => Search.getLastQuery() === '雪花' && !Search.isBusy());
    await page.locator('#btn-archives').click();
    await navCard('导航主题 A').locator('.warehouse-card-open').click();
    await page.locator('#topic-search').click();
    assert.strictEqual(await page.locator('#query').inputValue(), '雪花', '下一次仓库访问恢复最新搜索');
    // A completed search while viewing a topic discards the old return target.
    await page.locator('#btn-archives').click();
    await navCard('导航主题 B').locator('.warehouse-card-open').click();
    await page.evaluate(async () => Search.run('星空', 11, await SearchRecipe.currentContext()));
    assert.strictEqual(await page.evaluate(() => document.body.dataset.topic), 'false');
    await page.locator('#query').fill('星空');
    await page.locator('#btn-archives').click();
    await navCard('导航主题 A').locator('.warehouse-card-open').click();
    await page.locator('#topic-search').click();
    assert.strictEqual(await page.evaluate(() => Search.getLastQuery()), '星空');
    assert.strictEqual(await page.locator('#query').inputValue(), '星空');
    await runRemovalSmoke(page);
    await runManualAddSmoke(page);
    await runWarehouseUsabilitySmoke(page);
    await runOrganizingFeaturesSmoke(page);
    await runContinuousCollectionSmoke(page);
    await runTopicHistorySmoke(page);
    await runTopicCopySmoke(page);
    await runResultRelationsSmoke(page);
    await page.evaluate(() => {
      Search.restoreState(null);
      document.getElementById('query').value = '';
      document.dispatchEvent(new CustomEvent('search-completed'));
    });
    await page.locator('#btn-archives').click();
    await page.locator('#warehouse-query').fill('导航主题 A');
    await navCard('导航主题 A').locator('.warehouse-card-open').click();
    await page.locator('#topic-search').click();
    assert.strictEqual(await page.locator('#query').inputValue(), '', '没有历史搜索时恢复空搜索页');
    assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), 0);
    await page.locator('#btn-archives').click();
    await page.locator('#warehouse-query').fill('');
    await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 60);
    // Browser wiring stays isolated; real worker/file IO is covered by the
    // archiveStoreWorker test. Hold a background task to verify busy/error UI.
    await page.evaluate(() => {
      window.__bundleOpen = ArchiveStore.open;
      ArchiveStore.open = (...args) => {
        const archive = window.__bundleOpen(...args);
        return { ...archive,
          exportBundleAsync: () => new Promise((resolve, reject) => { window.__rejectBundle = reject; }),
          importBundleAsync: (text, options) => new Promise((resolve) => {
            window.__completeImport = () => resolve(archive.importBundle(text, options));
          }),
        };
      };
    });
    await page.locator('#warehouse-recovery').click();
    const recovery = page.locator('#warehouse-recovery-dialog');
    await recovery.locator('summary').filter({ hasText: '导入、导出与维护' }).click();
    await recovery.getByRole('button', { name: '导出仓库包', exact: true }).click();
    assert.strictEqual(await recovery.getAttribute('aria-busy'), 'true');
    assert(await recovery.getByRole('button', { name: '关闭', exact: true }).isDisabled());
    await page.keyboard.press('Escape');
    assert(await recovery.isVisible(), '后台包操作时 Esc 不关闭面板');
    await page.evaluate(() => window.__rejectBundle(new Error('后台线程模拟失败')));
    await page.waitForFunction(() => document.getElementById('warehouse-recovery-dialog').getAttribute('aria-busy') === 'false');
    assert((await recovery.textContent()).includes('后台线程模拟失败'));
    assert(!(await recovery.getByRole('button', { name: '关闭', exact: true }).isDisabled()));
    const importText = await page.evaluate(() => window.__bundleOpen(Config.pluginPath(), eagle.library.path).exportBundle());
    await recovery.locator('input[type=file]').setInputFiles({ name: 'warehouse-fixture.json',
      mimeType: 'application/json', buffer: Buffer.from(importText) });
    await page.waitForFunction(() => document.getElementById('warehouse-recovery-dialog').getAttribute('aria-busy') === 'true');
    assert((await recovery.textContent()).includes('正在校验并合并'));
    await page.evaluate(() => window.__completeImport());
    await page.waitForFunction(() => document.getElementById('warehouse-recovery-dialog').getAttribute('aria-busy') === 'false');
    assert((await recovery.textContent()).includes('已合并 0 个新主题'));
    await recovery.getByRole('button', { name: '关闭', exact: true }).click();
    await page.evaluate(() => { ArchiveStore.open = window.__bundleOpen; });
    await page.locator('#topic-search').click();
    const actionSearch = await page.evaluate(async () => {
      const context = await SearchRecipe.currentContext();
      const before = window.__requests.length;
      const first = await Search.run('眨眼', 11, context);
      const snapshot = Search.captureState();
      const camera = await Search.run('相机穿梭', 11, context);
      Search.restoreState(snapshot);
      return { first: first.ok, camera: camera.ok,
        requests: window.__requests.slice(before).filter((request) => request.url.includes('/api/v1/search')) };
    });
    assert(actionSearch.first && actionSearch.camera, '眨眼和运镜均可通过普通搜索返回');
    assert.strictEqual(actionSearch.requests.length, 2);
    assert(actionSearch.requests.every((request) => !('temporal_search' in request.body)));
    assert.strictEqual(await page.locator('#temporal-status').count(), 0);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    if (process.env.WAREHOUSE_SCREENSHOT) await page.screenshot({ path: process.env.WAREHOUSE_SCREENSHOT });
    assert.deepStrictEqual(errors, []);
    console.log('warehouse browser smoke passed: local scene lookup, in-place score editing, browse position/fading notice, manual scene add, reference scores, keyboard/bulk scoring, fixed top ties, update retention, cancel/write failure/conflicts, source topic preservation, empty targets, responsive layout, frame search, search restoration, scene removal/restore, navigation, categories, recovery and cross-library guards');
  } catch (error) {
    console.error(error);
    console.error('browser diagnostics', errors, await page?.evaluate(() => ({
      toast: document.querySelector('.toast')?.textContent,
      editorError: document.getElementById('warehouse-editor-error')?.textContent,
      requests: window.__requests,
      dialogs: [...document.querySelectorAll('dialog[open]')].map((dialog) => dialog.id),
      manualAdd: {
        target: document.getElementById('manual-add-target')?.value,
        status: document.getElementById('manual-add-status')?.textContent,
        impact: document.getElementById('manual-add-impact')?.textContent,
        progress: document.getElementById('manual-add-progress')?.textContent,
        score: document.getElementById('manual-add-score')?.value,
        position: document.getElementById('manual-add-position')?.textContent,
      },
      focus: document.activeElement?.id,
      describeAborted: window.__describeAborted,
      frameBusy: typeof FrameSearch !== 'undefined' ? FrameSearch.isBusy() : null,
      results: typeof Search !== 'undefined' ? Search.getRawMatches().length : null,
      filter: typeof Search !== 'undefined' ? Search.getArchiveFilter() : null,
      filterQuery: document.getElementById('topic-scene-query')?.value,
      filterError: document.getElementById('result-filter-error')?.textContent,
      preview: (() => { const v = document.getElementById('preview-video'); return {
        src: v?.src, ready: v?.readyState, seeking: v?.seeking, time: v?.currentTime,
        duration: v?.duration, error: v?.error?.message, fixtureSize: window.__fixtureVideo?.size,
      }; })(),
    })));
    throw error;
  } finally {
    const fetchClipRequests = page && !page.isClosed() ? await page.evaluate(() => window.__clipRequests || []) : [];
    await browser.close();
    if (fixtureDir && path.dirname(fixtureDir) === os.tmpdir()
        && path.basename(fixtureDir).startsWith('eagle-warehouse-media-')) {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
    assert.deepStrictEqual([...clipRequests, ...fetchClipRequests], [], '原视频预览、媒体失败与拖出均不请求切片转码');
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
