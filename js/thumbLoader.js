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
  let generation = 0;
  let cacheGeneration = 0;

  function cachedSource(url) {
    const entry = cache.get(url);
    if (!entry) return null;
    cache.delete(url);
    cache.set(url, entry);
    return entry.source;
  }

  function remember(url, source) {
    // 保留原始压缩图片字节，不持有离屏 DOM/解码位图；按双字节字符串保守计费。
    const bytes = (url.length + source.length) * 2;
    if (!maxEntries || bytes > maxBytes) return;
    // 同时写入磁盘缓存，下次打开插件可不等搜索服务直接显示。
    if (typeof ThumbDiskCache !== 'undefined') ThumbDiskCache.write(url, source);
    if (cache.has(url)) cacheBytes -= cache.get(url).bytes;
    cache.delete(url);
    cache.set(url, { source, bytes });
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
      const { img, url, onError, token } = queue.shift();
      const cacheToken = cacheGeneration;
      active += 1;
      let settled = false;
      let source = cachedSource(url);
      let request = null;
      const done = (event) => {
        if (settled) return;
        settled = true;
        active -= 1;
        img.onload = null;
        img.onerror = null;
        if (event?.type === 'load') {
          img.style.visibility = '';
          delete img.dataset.thumbnailFailed;
          failed.delete(img);
        } else if (event?.type === 'error' && token === generation) {
          img.dataset.thumbnailFailed = 'true';
          failed.set(img, { url, onError });
        }
        if (event?.type === 'load' && source && cacheToken === cacheGeneration) remember(url, source);
        if (request && pending.get(url) === request) pending.delete(url);
        try { if (event?.type === 'error' && token === generation) onError?.(); } finally { pump(); }
      };
      img.onload = done;
      img.onerror = done;
      if (source) {
        img.src = source;
      } else if (maxEntries && maxBytes && /^https?:\/\//i.test(url)
          && typeof fetch === 'function' && typeof FileReader !== 'undefined') {
        request = pending.get(url);
        if (!request) {
          // 内存未命中时先读磁盘缓存，缺失或已失效再请求服务。
          request = typeof ThumbDiskCache !== 'undefined'
            ? ThumbDiskCache.read(url).then((data) => data || readImage(url))
            : readImage(url);
          pending.set(url, request);
        }
        request.then((data) => {
          source = data;
          img.src = data;
        }, () => {
          // 不支持 fetch/CORS 或服务暂时失败时沿用原生图片加载及已有回退。
          img.src = url;
        });
      } else {
        img.src = url;
      }
    }
  }

  return {
    async peek(url) {
      return cachedSource(url) || (typeof ThumbDiskCache !== 'undefined' ? await ThumbDiskCache.read(url) : null);
    },
    configure(cfg) {
      maxEntries = cfg.thumbnailCacheMaxEntries ?? 5000;
      maxBytes = (cfg.thumbnailCacheMaxMB ?? 128) * 1024 * 1024;
      trim();
      if (typeof ThumbDiskCache !== 'undefined') ThumbDiskCache.configure(cfg);
    },
    load(img, url, onError) {
      img.style.visibility = 'hidden';
      delete img.dataset.thumbnailFailed;
      const source = cachedSource(url);
      if (source) {
        // 已确认能解码的数据直接显示，不等待懒加载观察器或网络队列。
        img.src = source;
        img.style.visibility = '';
        return;
      }
      const token = generation;
      const enqueue = () => {
        if (token !== generation) return;
        queue.push({ img, url, onError, token });
        pump();
      };
      // 观察器只决定何时入队；所有实际图片请求共用六个槽位。
      if (typeof LazyLoad !== 'undefined') {
        LazyLoad.observe(img, enqueue);
      } else {
        enqueue();
      }
    },
    discard(img) {
      if (typeof LazyLoad !== 'undefined') LazyLoad.unobserve(img);
      const index = queue.findIndex((request) => request.img === img);
      if (index !== -1) queue.splice(index, 1);
    },
    clear() {
      generation += 1;
      queue.length = 0;
      // 已开始请求仍占并发槽位直到完成；保留缓存及在途共享请求供新页面复用。
      if (typeof LazyLoad !== 'undefined') {
        LazyLoad.clear();
      }
    },
    resetCache() {
      this.clear();
      cacheGeneration += 1;
      cache.clear(); pending.clear(); cacheBytes = 0;
    },
    retryFailed() {
      document.querySelectorAll('img[data-thumbnail-failed]').forEach((img) => {
        const request = failed.get(img);
        if (request) this.load(img, request.url, request.onError);
      });
    },
  };
})();
