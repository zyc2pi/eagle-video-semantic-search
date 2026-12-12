/**
 * searchCache.js
 * 搜索结果缓存 - 减少重复查询
 *
 * 功能：
 * - 缓存最近的搜索结果（包括文本搜索和视觉搜索）
 * - 基于查询参数自动生成缓存键
 * - LRU 策略，自动清理最旧的缓存
 * - 支持手动清除缓存
 */

const SearchCache = (() => {
  const MAX_CACHE_SIZE = 50; // 最多缓存 50 个查询结果
  const MAX_CACHE_AGE_MS = 5 * 60 * 1000; // 外部更新的兼容兜底，读取不延长有效期
  const cache = new Map(); // key -> { results, timestamp, indexNames }
  const MAX_CACHED_MATCHES = 250000; // 同时限制所有查询的累计片段数
  const crypto = require('crypto');
  const UNORDERED_FIELDS = new Set(['indexNames', 'index_names', 'allowedVideoPaths', 'allowed_video_paths']);

  // 仅候选范围为无序集合；帧列表等其他数组保持顺序，避免改变查询语义。
  function canonicalize(value, field = '') {
    if (Array.isArray(value)) {
      const entries = value.map(entry => canonicalize(entry));
      return UNORDERED_FIELDS.has(field)
        ? entries.sort((a, b) => {
          const left = typeof a === 'string' ? a : JSON.stringify(a);
          const right = typeof b === 'string' ? b : JSON.stringify(b);
          return left < right ? -1 : left > right ? 1 : 0;
        })
        : entries;
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort()
        .filter(key => value[key] !== undefined)
        .map(key => [key, canonicalize(value[key], key)]));
    }
    return value;
  }

  /**
   * 生成缓存键
   * @param {Object} params - 搜索参数
   * @returns {string} 缓存键
   */
  function makeKey(params) {
    // 完整参数包含查询种类、帧/图片内容、设置、库身份和候选范围。
    // 哈希后缓存键不会持有大幅 base64，也不会因分隔符或对象属性顺序碰撞。
    // 文本精搜的设置和实际模型路径也由调用方传入。
    return crypto.createHash('sha256').update(JSON.stringify(canonicalize(params))).digest('hex');
  }

  // 最多遍历 50 个键，不扫描或序列化片段内容。Map 插入顺序即 LRU 顺序。
  function pruneExpired(now) {
    let count = 0;
    for (const [key, entry] of cache) {
      if (now - entry.timestamp >= MAX_CACHE_AGE_MS) cache.delete(key);
      else count += entry.results.length;
    }
    return count;
  }

  function get(params) {
    const key = makeKey(params);
    pruneExpired(Date.now());
    const cached = cache.get(key);
    if (!cached) return null;
    cache.delete(key);
    cache.set(key, cached);
    return cached.results;
  }

  function set(params, results) {
    const key = makeKey(params);
    const now = Date.now();
    cache.delete(key);
    let count = pruneExpired(now);
    if (results.length > MAX_CACHED_MATCHES) return;
    while (cache.size >= MAX_CACHE_SIZE || count + results.length > MAX_CACHED_MATCHES) {
      const oldest = cache.keys().next().value;
      count -= cache.get(oldest).results.length;
      cache.delete(oldest);
    }
    cache.set(key, {
      results, timestamp: now,
      indexNames: [...(params.indexNames || params.index_names || [])]
    });
  }

  function clear() {
    cache.clear();
  }

  function clearForIndex(indexName) {
    for (const [key, entry] of cache) {
      if (entry.indexNames.includes(indexName)) cache.delete(key);
    }
  }

  /**
   * 获取缓存统计信息
   * @returns {Object} 统计信息
   */
  function stats() {
    pruneExpired(Date.now());
    return {
      size: cache.size,
      maxSize: MAX_CACHE_SIZE,
      keys: Array.from(cache.keys())
    };
  }

  return {
    get,
    set,
    clear,
    clearForIndex,
    stats
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = SearchCache;
}
