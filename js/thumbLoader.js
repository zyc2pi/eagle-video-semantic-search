/* ---------- 缩略图限流加载 ---------- */
const ThumbLoader = (() => {
  const THUMB_CONCURRENCY = 6;  // 缩略图并发上限（服务端缓存未命中时需要 ffmpeg 抽帧）
  const queue = [];
  const cache = new Map();
  const pending = new Map();
  const failed = new WeakMap();
  let maxEntries = 5000;
  let maxBytes = 128 * 1024 * 1024;
  let cacheBytes = 0;
  let active = 0;
  const scopeGenerations = new Map();
  let cacheGeneration = 0;
  const generationOf = (scope) => scopeGenerations.get(scope) || 0;
  const bumpScope = (scope) => scopeGenerations.set(scope, generationOf(scope) + 1);

  const stampOf = (url) => typeof ThumbDiskCache === 'undefined' ? null : ThumbDiskCache.stamp(url);

  function cachedSource(url) {
    const entry = cache.get(url);
    if (!entry) return null;
    cache.delete(url);
    if (entry.stamp !== stampOf(url)) {
      cacheBytes -= entry.bytes;
      return null;
    }
    cache.set(url, entry);
    return entry.source;
  }

  function remember(url, source, stamp) {
    // 保留原始压缩图片字节，不持有离屏 DOM/解码位图；按双字节字符串保守计费。
    const bytes = (url.length + source.length) * 2;
    if (!maxEntries || bytes > maxBytes) return;
    // 同时写入磁盘缓存，下次打开插件可不等搜索服务直接显示。
    if (typeof ThumbDiskCache !== 'undefined') ThumbDiskCache.write(url, source);
    if (cache.has(url)) cacheBytes -= cache.get(url).bytes;
    cache.delete(url);
    cache.set(url, { source, bytes, stamp });
    cacheBytes += bytes;
    trim();
  }

  function trim() {
    while (cache.size > maxEntries || cacheBytes > maxBytes) {
      const oldest = cache.keys().next().value;
      cacheBytes -= cache.get(oldest).bytes;
      cache.delete(oldest);
    }
  }

  async function readImage(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`预览图请求失败：${response.status}`);
      const blob = await response.blob();
      if (!blob.type.startsWith('image/')) throw new Error('预览图响应不是图片');
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.onabort = () => reject(new Error('预览图读取已取消'));
        reader.readAsDataURL(blob);
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  function pump() {
    while (active < THUMB_CONCURRENCY && queue.length) {
      // 入队发生在卡片插入 DOM 之前，不能用 isConnected 过滤；
      // 换一轮结果时 clear() 已清空队列，不会有陈旧请求。
      const { img, url, onError, token, scope } = queue.shift();
      const cacheToken = cacheGeneration;
      const stamp = stampOf(url);
      active += 1;
      let settled = false;
      let source = cachedSource(url);
      let request = null;
      let diskHit = null;
      const nativeFallback = () => { source = null; img.src = url; };
      const done = (event) => {
        if (settled) return;
        const changed = stamp !== stampOf(url);
        if (!changed && event?.type === 'error' && diskHit && token === generationOf(scope)) {
          diskHit.invalidate();
          diskHit = null;
          // 复用当前并发槽位；同一坏图的多个订阅者只回源一次。
          request.retry ??= readImage(url);
          request.retry.then((data) => { source = data; img.src = data; }, nativeFallback);
          return;
        }
        settled = true;
        active -= 1;
        img.onload = null;
        img.onerror = null;
        if (request && pending.get(url) === request) pending.delete(url);
        if (changed) {
          img.style.visibility = 'hidden';
          if (token === generationOf(scope)) queue.push({ img, url, onError, token, scope });
          pump();
          return;
        }
        if (event?.type === 'load') {
          img.style.visibility = '';
          delete img.dataset.thumbnailFailed;
          failed.delete(img);
        } else if (event?.type === 'error' && token === generationOf(scope)) {
          img.dataset.thumbnailFailed = 'true';
          if (!failed.has(img)) failed.set(img, { url, onError, scope });
        }
        if (event?.type === 'load' && source && cacheToken === cacheGeneration) {
          remember(url, source, stamp);
        }
        try { if (event?.type === 'error' && token === generationOf(scope)) onError?.(); } finally { pump(); }
      };
      img.onload = done;
      img.onerror = done;
      if (source) {
        img.src = source;
      } else if (maxEntries && maxBytes && /^https?:\/\//i.test(url)
          && typeof fetch === 'function' && typeof FileReader !== 'undefined') {
        request = pending.get(url);
        if (!request || request.stamp !== stamp) {
          // 内存未命中时先读磁盘缓存，缺失或已失效再请求服务。
          const promise = typeof ThumbDiskCache !== 'undefined'
            ? ThumbDiskCache.readEntry(url).then((hit) => hit || readImage(url))
            : readImage(url);
          request = { stamp, promise };
          pending.set(url, request);
        }
        request.promise.then((data) => {
          if (typeof data !== 'string') diskHit = data;
          source = diskHit ? diskHit.source : data;
          img.src = source;
        }, nativeFallback);
      } else {
        img.src = url;
      }
    }
  }

  return {
    cached(url) {
      return cachedSource(url);
    },
    async peek(url) {
      return cachedSource(url) || (typeof ThumbDiskCache !== 'undefined' ? await ThumbDiskCache.read(url) : null);
    },
    configure(cfg) {
      maxEntries = cfg.thumbnailCacheMaxEntries ?? 5000;
      maxBytes = (cfg.thumbnailCacheMaxMB ?? 128) * 1024 * 1024;
      trim();
      if (typeof ThumbDiskCache !== 'undefined') ThumbDiskCache.configure(cfg);
    },
    load(img, url, onError, options = {}) {
      const scope = options?.scope || 'search';
      const immediate = options?.immediate === true;
      img.style.visibility = 'hidden';
      delete img.dataset.thumbnailFailed;
      if (!options?.fallback) failed.delete(img);
      const source = cachedSource(url);
      if (source) {
        // 已确认能解码的数据直接显示，不等待懒加载观察器或网络队列。
        failed.delete(img);
        img.src = source;
        img.style.visibility = '';
        return;
      }
      const token = generationOf(scope);
      const enqueue = () => {
        if (token !== generationOf(scope)) return;
        queue.push({ img, url, onError, token, scope });
        pump();
      };
      // 观察器只决定何时入队；所有实际图片请求共用六个槽位。
      if (!immediate && typeof LazyLoad !== 'undefined') {
        LazyLoad.observe(img, enqueue, scope);
      } else {
        enqueue();
      }
    },
    discard(img) {
      if (typeof LazyLoad !== 'undefined') LazyLoad.unobserve(img);
      const index = queue.findIndex((request) => request.img === img);
      if (index !== -1) queue.splice(index, 1);
    },
    clear(scope = 'search') {
      if (scope === 'all') {
        const scopes = new Set(['search', 'warehouse', ...scopeGenerations.keys()]);
        queue.forEach((request) => scopes.add(request.scope));
        scopes.forEach(bumpScope);
        queue.length = 0;
        if (typeof LazyLoad !== 'undefined') LazyLoad.clear();
        return;
      }
      bumpScope(scope);
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].scope === scope) queue.splice(i, 1);
      }
      // 已开始请求仍占并发槽位直到完成；保留缓存及在途共享请求供新页面复用。
      if (typeof LazyLoad !== 'undefined') {
        LazyLoad.clear(scope);
      }
    },
    resetCache() {
      this.clear('all');
      cacheGeneration += 1;
      cache.clear(); pending.clear(); cacheBytes = 0;
    },
    retryFailed() {
      document.querySelectorAll('img[data-thumbnail-failed]').forEach((img) => {
        const request = failed.get(img);
        if (request) this.load(img, request.url, request.onError, { scope: request.scope, immediate: request.scope === 'warehouse' });
      });
    },
  };
})();
