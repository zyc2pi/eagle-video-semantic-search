const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function fixture(lazy = true, observerAvailable = true, network = false, limits = {}) {
  const observers = [];
  const starts = [];
  const requests = [];
  class Observer {
    constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
  }
  class Image {
    constructor() { this.listeners = {}; this.style = {}; this.dataset = {}; }
    addEventListener(type, listener) { (this.listeners[type] ||= new Set()).add(listener); }
    removeEventListener(type, listener) { this.listeners[type]?.delete(listener); }
    set src(url) { this.url = url; starts.push(url); }
    fire(type) {
      const event = { type };
      this[`on${type}`]?.(event);
      for (const listener of [...(this.listeners[type] || [])]) listener(event);
    }
  }
  const context = { document: { addEventListener() {} }, console };
  if (network) Object.assign(context, {
    AbortController, setTimeout, clearTimeout,
    fetch: (url) => new Promise((resolve, reject) => requests.push({ url, resolve, reject })),
    FileReader: class {
      readAsDataURL(blob) { this.result = blob.data; this.onload(); }
    },
  });
  if (observerAvailable) context.IntersectionObserver = Observer;
  vm.createContext(context);
  if (lazy) vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/dom.js'), 'utf8'), context);
  const source = fs.readFileSync(path.join(__dirname, '../js/thumbLoader.js'), 'utf8')
    .replace('let maxEntries = 5000;', `let maxEntries = ${limits.entries || 5000};`)
    .replace('let maxBytes = 128 * 1024 * 1024;', `let maxBytes = ${limits.bytes || 128 * 1024 * 1024};`);
  vm.runInContext(source + "\nthis.loader = ThumbLoader;", context);
  const enter = (images) => observers[0]?.callback(images.map((target) => ({ target, isIntersecting: true })));
  const respond = async (request, data = 'data:image/jpeg;base64,original') => {
    request.resolve({ ok: true, blob: async () => ({ type: 'image/jpeg', data }) });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { loader: context.loader, Image, starts, enter, observers, requests, respond, context };
}

for (const lazy of [true, false]) {
  const f = fixture(lazy);
  const images = Array.from({ length: 20 }, () => new f.Image());
  images.forEach((image, i) => f.loader.load(image, `image-${i}`));
  if (lazy) assert.strictEqual(f.starts.length, 0, '离屏图不请求');
  f.enter(images);
  assert.strictEqual(f.starts.length, 6, '大量图片同时进入视口仍最多六个请求');
  let existingLoads = 0;
  images[0].addEventListener('load', () => existingLoads++);
  images[0].fire('load');
  assert.strictEqual(existingLoads, 1, '已有ready监听不被队列覆盖');
  assert.strictEqual(f.starts.length, 7, '完成释放一个槽位');
  images[0].fire('load');
  assert.strictEqual(f.starts.length, 7, '重复事件不重复释放');
}

{
  const f = fixture();
  const image = new f.Image();
  let fallbackCalls = 0;
  let removed = 0;
  f.loader.load(image, 'broken', () => {
    fallbackCalls++;
    f.loader.load(image, 'fallback', () => removed++);
  });
  f.enter([image]);
  image.fire('error');
  assert.strictEqual(fallbackCalls, 1, '首次失败调用回退');
  f.enter([image]);
  assert.deepStrictEqual(f.starts, ['broken', 'fallback']);
  image.fire('error');
  assert.strictEqual(removed, 1, '备用图失败只处理一次');
  image.fire('error');
  assert.strictEqual(removed, 1);
}

{
  const f = fixture();
  const image = new f.Image();
  f.context.document.querySelectorAll = () => [image];
  const options = { scope: 'warehouse', immediate: true };
  f.loader.load(image, 'primary', () => f.loader.load(image, 'backup', null, { ...options, fallback: true }), options);
  image.fire('error');
  image.fire('error');
  assert.strictEqual(image.dataset.thumbnailFailed, 'true');
  f.loader.retryFailed();
  assert.deepStrictEqual(f.starts, ['primary', 'backup', 'primary'], '服务重连应重试主图');
  image.fire('load');
  assert.strictEqual(image.style.visibility, '');
  assert.strictEqual(image.dataset.thumbnailFailed, undefined);
}

{
  const f = fixture();
  const oldImages = Array.from({ length: 12 }, () => new f.Image());
  let staleFallbacks = 0;
  oldImages.forEach((image, i) => f.loader.load(image, `old-${i}`, () => staleFallbacks++));
  f.enter(oldImages.slice(0, 10));
  f.loader.clear();
  const fresh = new f.Image();
  f.loader.load(fresh, 'fresh');
  f.enter([...oldImages, fresh]);
  assert.strictEqual(f.starts.length, 6, '换页时已开始请求继续占槽，清空不能产生超过六个请求');
  oldImages[0].fire('error');
  assert.strictEqual(staleFallbacks, 0, '换页不再触发旧页面备用图');
  assert.strictEqual(f.starts.at(-1), 'fresh');
  assert.strictEqual(f.starts.length, 7, '旧请求完成后正确启用新页请求');
}

{
  const f = fixture(true, false);
  f.loader.load(new f.Image(), 'eager');
  assert.deepStrictEqual(f.starts, ['eager'], '观察器不可用时安全降级');
}

{
  // 搜索页 clear() 不能取消仓库封面队列，两者共享 6 并发槽位；clear('warehouse') 不影响搜索队列。
  const f = fixture(true);
  const searchImgs = Array.from({ length: 8 }, () => new f.Image());
  const warehouseImgs = Array.from({ length: 4 }, () => new f.Image());
  searchImgs.forEach((img, i) => f.loader.load(img, `search-${i}`));
  warehouseImgs.forEach((img, i) => f.loader.load(img, `cover-${i}`, null, { scope: 'warehouse', immediate: true }));
  assert.strictEqual(f.starts.length, 4, 'immediate 仓库封面跳过二次观察器并共享并发池');
  f.enter(searchImgs);
  assert.strictEqual(f.starts.length, 6, '搜索与仓库封面合并仍不超过 6 并发');
  f.loader.clear(); // 默认只清理 search 作用域
  const extraCover = new f.Image();
  f.loader.load(extraCover, 'cover-extra', null, { scope: 'warehouse', immediate: true });
  warehouseImgs[0].fire('load');
  assert.strictEqual(f.starts.at(-1), 'cover-extra', '搜索换页 clear 不应丢弃仓库封面队列');
  const searchAfter = new f.Image();
  f.loader.load(searchAfter, 'search-after');
  f.enter([searchAfter]);
  f.loader.clear('warehouse');
  warehouseImgs[1].fire('load');
  assert.strictEqual(f.starts.at(-1), 'search-after', 'clear(warehouse) 不应丢弃搜索队列');
}

async function cacheRegression() {
  const url = 'http://localhost/get_preview?video_path=library/a.mp4&frame=10';
  const f = fixture(true, true, true);
  const first = new f.Image();
  const duplicate = new f.Image();
  f.loader.load(first, url);
  f.loader.load(duplicate, url);
  assert.strictEqual(f.requests.length, 0, '未缓存的离屏图片不下载');
  f.enter([first, duplicate]);
  assert.strictEqual(f.requests.length, 1, '同一图片的并发读取合并');
  f.loader.clear();
  const nextPage = new f.Image();
  f.loader.load(nextPage, url);
  f.enter([nextPage]);
  assert.strictEqual(f.requests.length, 1, '换页复用尚未完成的请求');
  await f.respond(f.requests[0]);
  for (const img of [first, duplicate, nextPage]) img.fire('load');
  f.loader.clear();
  const revisit = new f.Image();
  f.loader.load(revisit, url);
  assert.strictEqual(revisit.url, first.url, '重复主题/搜索直接使用原图片数据，无需等待观察器');
  assert.strictEqual(f.requests.length, 1, '缓存命中不再访问服务');

  const otherFrame = new f.Image();
  const otherLibrary = new f.Image();
  const otherServer = new f.Image();
  f.loader.load(otherFrame, url + '0');
  f.loader.load(otherLibrary, url.replace('library/', 'other-library/'));
  f.loader.load(otherServer, url.replace('localhost', 'other-server'));
  f.enter([otherFrame, otherLibrary, otherServer]);
  assert.strictEqual(f.requests.length, 4, '帧号、库路径和服务地址不同不能串图');
  await Promise.all(f.requests.slice(1).map((r) => f.respond(r)));
  [otherFrame, otherLibrary, otherServer].forEach((img) => img.fire('load'));

  for (const limits of [{ entries: 2 }, { bytes: 260 }]) {
    const bounded = fixture(false, true, true, limits);
    for (const suffix of ['a', 'b']) {
      const img = new bounded.Image();
      bounded.loader.load(img, `http://image/${suffix}`);
      await bounded.respond(bounded.requests.at(-1));
      img.fire('load');
    }
    bounded.loader.load(new bounded.Image(), 'http://image/a');
    const third = new bounded.Image();
    bounded.loader.load(third, 'http://image/c');
    await bounded.respond(bounded.requests.at(-1));
    third.fire('load');
    const hot = new bounded.Image();
    bounded.loader.load(hot, 'http://image/a');
    assert(hot.url.startsWith('data:'), '常访问图片优先保留');
    const evicted = new bounded.Image();
    bounded.loader.load(evicted, 'http://image/b');
    assert.strictEqual(bounded.requests.length, 4, '条数/字节超限都淘汰最久未使用图片');
    await bounded.respond(bounded.requests.at(-1));
    evicted.fire('load');
  }

  const failed = fixture(false, true, true);
  let fallbacks = 0;
  const broken = new failed.Image();
  failed.loader.load(broken, url, () => fallbacks++);
  failed.requests[0].reject(new Error('offline'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(broken.url, url, 'fetch失败仍能走原生加载');
  broken.fire('error');
  assert.strictEqual(fallbacks, 1, '原生失败仍调用现有备用图逻辑');
  const retry = new failed.Image();
  failed.loader.load(retry, url);
  assert.strictEqual(failed.requests.length, 2, '失败不进入缓存，下次可重试');
  await failed.respond(failed.requests[1]);
  retry.fire('error');
  const badImageRetry = new failed.Image();
  failed.loader.load(badImageRetry, url);
  assert.strictEqual(failed.requests.length, 3, '无法解码的成功响应也不进入缓存');
  await failed.respond(failed.requests[2]);
  badImageRetry.fire('load');
  failed.loader.configure({ thumbnailCacheMaxEntries: 0, thumbnailCacheMaxMB: 128 });
  const disabled = new failed.Image();
  failed.loader.load(disabled, url);
  assert.strictEqual(disabled.url, url, '设为0立即清空缓存并恢复原生加载');
  disabled.fire('load');
  failed.loader.configure({ thumbnailCacheMaxEntries: 5000, thumbnailCacheMaxMB: 128 });
  const enabled = new failed.Image();
  failed.loader.load(enabled, url);
  assert.strictEqual(failed.requests.length, 4, '重新开启后恢复缓存读取');
  await failed.respond(failed.requests[3]);
  enabled.fire('load');
  failed.loader.configure({ thumbnailCacheMaxEntries: 5000, thumbnailCacheMaxMB: 0 });
  const zeroBytes = new failed.Image();
  failed.loader.load(zeroBytes, url);
  assert.strictEqual(zeroBytes.url, url, '内存上限设为0也立即清空缓存');
  zeroBytes.fire('load');
  await stampRegression();
  console.log('thumbnail loader regression passed');
}

async function stampRegression() {
  const f = fixture(false, true, true);
  const video = { size: 100, lastModified: 1 };
  const url = 'http://localhost/get_preview?video_path=a.mp4&frame=1';
  const files = new Map();
  const disk = {
    mkdirSync() {}, existsSync: () => false, readdirSync: () => [],
    writeFileSync() {}, renameSync() {}, unlinkSync() {},
    promises: {
      writeFile: async (name, data) => files.set(name, data),
      readFile: async name => files.get(name),
      unlink: async name => files.delete(name), rename: async () => {},
    },
  };
  Object.assign(f.context, { URL, Buffer, process, window: { addEventListener() {} },
    require: name => name === 'fs' ? disk : require(name), Bridge: { itemForPath: () => video } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/thumbDiskCache.js'), 'utf8')
    + '\nThumbDiskCache.init("fixture");', f.context);
  const tick = () => new Promise(setImmediate);
  const load = async () => { const img = new f.Image(); f.loader.load(img, url); await tick(); return img; };
  const first = await load();
  await f.respond(f.requests[0], 'data:image/jpeg;base64,YQ==');
  first.fire('load');
  await tick();
  assert(f.loader.cached(url));
  video.lastModified++;
  assert.strictEqual(f.loader.cached(url), null, '同路径换源不能复用旧内存图');
  assert.strictEqual(await f.loader.peek(url), null);
  const stale = await load();
  await f.respond(f.requests[1], 'data:image/jpeg;base64,Yg==');
  video.size++;
  const fresh = await load();
  assert.strictEqual(f.requests.length, 3, '不能复用旧指纹在途请求');
  stale.fire('load');
  assert.strictEqual(stale.style.visibility, 'hidden');
  await tick();
  assert.strictEqual(await f.loader.peek(url), null, '旧响应不能污染新指纹的磁盘或内存');
  await f.respond(f.requests[2], 'data:image/jpeg;base64,Yw==');
  fresh.fire('load');
  assert.strictEqual(stale.url, fresh.url, '换源时原订阅者重新获取新图');
  stale.fire('load');
  await tick();
  f.loader.resetCache();
  const corrupt = await load();
  assert.strictEqual(corrupt.url, 'data:image/jpeg;base64,Yw==');
  corrupt.fire('error');
  await tick();
  assert.strictEqual(f.requests.length, 4, '解码失败应在原槽位回源一次');
  await f.respond(f.requests[3], 'data:image/jpeg;base64,Yw==');
  corrupt.fire('load');
  await tick();
  f.loader.resetCache();
  for (const name of files.keys()) files.set(name, Buffer.alloc(0));
  assert.strictEqual(await f.loader.peek(url), null, '截断的磁盘图不能再次命中');
}
cacheRegression().catch((error) => { console.error(error); process.exitCode = 1; });
