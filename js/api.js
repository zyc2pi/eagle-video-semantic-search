/* Auto-scenes-extraction 服务 /api/v1 客户端 */
const Api = (() => {
  // 默认 5 分钟超时：服务端卡死时 UI 不至于永远停在「搜索中…」；
  // 长任务（导出/mini-rerank 搜索）单独放宽到 10 分钟，传 0 表示不超时。
  const DEFAULT_TIMEOUT_MS = 300000;
  const LONG_TIMEOUT_MS = 600000;

  async function fetchJson(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const controller = new AbortController();
    const callerSignal = options.signal;
    let timedOut = false;
    const abort = () => controller.abort();
    if (callerSignal?.aborted) abort();
    else callerSignal?.addEventListener('abort', abort, { once: true });
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
    try {
      const resp = await fetch(url, { ...options, signal: controller.signal });
      let data;
      try { data = await resp.json(); }
      catch (error) {
        // JSON parsing may reject while the response body is still streaming.
        // Cancellation, timeout and transport failures must reach the caller.
        if (controller.signal.aborted || error.name !== 'SyntaxError') throw error;
        data = null;
      }
      if (controller.signal.aborted) throw new Error('Response body interrupted');
      return { ok: resp.ok, status: resp.status, data };
    } catch (e) {
      if (controller.signal.aborted) {
        const error = new Error(timedOut ? '请求超时（服务可能繁忙，可稍后重试）' : '已取消等待；服务端计算可能仍在继续');
        error.name = timedOut ? 'TimeoutError' : 'AbortError';
        throw error;
      }
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', abort);
    }
  }

  function post(path, body, timeoutMs = DEFAULT_TIMEOUT_MS, requestOptions = {}) {
    if (requestOptions.archiveRequest) {
      return requestOptions.archiveRequest(`${Config.baseUrl()}${path}`, body,
        requestOptions.timeoutMs ?? timeoutMs, requestOptions.signal);
    }
    return fetchJson(`${Config.baseUrl()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...requestOptions.headers },
      body: JSON.stringify(body),
      signal: requestOptions.signal,
    }, requestOptions.timeoutMs ?? timeoutMs);
  }

  async function health(timeoutMs = 1500) {
    try {
      const r = await fetchJson(`${Config.baseUrl()}/api/v1/health`, {}, timeoutMs);
      return r.ok && r.data && r.data.success === true;
    } catch {
      return false;
    }
  }

  async function healthInfo() {
    const r = await fetchJson(`${Config.baseUrl()}/api/v1/health`, {}, 5000);
    if (!r.ok) throw new Error('服务能力查询失败');
    return r.data;
  }

  async function resolveLibrary(path, name) {
    const r = await post('/api/v1/libraries/resolve', { path, name }, 10000);
    if (!r.ok || !r.data?.library) throw new Error(r.data?.error || '素材库身份解析失败');
    return r.data.library;
  }

  async function associateLibrary(id, path) {
    const r = await post('/api/v1/libraries/associate', { library_id: id, path, confirm: true }, 10000);
    if (!r.ok) throw new Error(r.data?.error || '素材库关联失败');
    return r.data;
  }

  async function listIndexJobs(libraryId) {
    const library = libraryId ? `&library_id=${encodeURIComponent(libraryId)}` : '';
    // 兼容仍在首次请求时读取旧历史的服务。
    const r = await fetchJson(`${Config.baseUrl()}/api/v1/index/jobs?summary=1${library}`, {}, 30000);
    if (!r.ok) throw new Error(r.data?.error || '任务列表读取失败');
    return r.data?.jobs || [];
  }

  async function listIndexes(libraryId) {
    const r = await fetchJson(`${Config.baseUrl()}/api/v1/indexes${libraryId ? `?library_id=${encodeURIComponent(libraryId)}` : ''}`);
    if (!r.ok) throw new Error(r.data?.error || '索引列表读取失败');
    return (r.data && r.data.indexes) || [];
  }

  async function listModels() {
    const r = await fetchJson(`${Config.baseUrl()}/api/v1/models`);
    return (r.data && r.data.models) || [];
  }

  async function listModelCatalog() {
    const r = await fetchJson(`${Config.baseUrl()}/api/v1/models/catalog`);
    if (!r.ok || r.data?.success !== true) throw new Error(r.data?.error || '模型清单读取失败（请重启搜索服务以加载新版接口）');
    return r.data.models || [];
  }

  function downloadModel(key, mirror = true) {
    return post('/api/v1/models/download', { key, mirror: !!mirror });
  }

  function deleteModel(key) {
    return post('/api/v1/models/delete', { key, confirm: true });
  }

  async function startIndex(videoPaths, indexName, modelName, rebuild = false, pruneMissing = false, metadata = {}, cfg = Config.get(), canSubmit) {
    const transnet = cfg.indexShotDetection === 'transnetv2';
    if (pruneMissing || transnet || ['dinov3_cses', 'content_adaptive'].includes(cfg.indexFrameSelection)) {
      try {
        const info = await healthInfo();
        if (pruneMissing && !info?.capabilities?.library_prune) throw new Error('当前搜索服务需要重启，以支持全库失效项清理');
        if (transnet && !info?.capabilities?.transnetv2_shots) {
          throw new Error('后端未就绪 TransNetV2：请重启搜索服务；若仍不可用，在后端运行 python\\python.exe tools\\prepare_transnetv2.py 准备权重');
        }
        if (['dinov3_cses', 'content_adaptive'].includes(cfg.indexFrameSelection)) {
          const capability = cfg.indexFrameSelection === 'content_adaptive' ? 'content_adaptive_frames' : 'smart_frame_selection';
          if (!info?.capabilities?.[capability]) throw new Error('当前搜索服务尚不支持所选选帧方式，请更新并重启配套后端');
        }
      } catch (error) {
        error.indexNotSubmitted = true;
        throw error;
      }
    }
    if (canSubmit && !canSubmit()) throw Object.assign(new Error('自动索引已暂停'), { indexNotSubmitted: true });
    return post('/api/v1/index', {
      library_id: metadata.library_id,
      library_path: metadata.library_path,
      source: metadata.source,
      idempotency_key: metadata.idempotency_key,
      video_paths: videoPaths,
      index_name: indexName,
      model_name: modelName,
      resume: !rebuild,
      prune_missing: !!pruneMissing,
      options: {
        sample_interval: cfg.indexSampleInterval,
        output_resolution: String(cfg.indexResolution),
        min_scene_length: cfg.indexMinSceneLen,
        ...(metadata.motionPaths?.length ? {capture_motion_paths:metadata.motionPaths} : {}),
        batch_size: cfg.indexBatchSize,
        cosine_similarity_threshold: cfg.indexSceneThreshold,
        localmax_order: cfg.indexLocalmaxOrder,
        frame_selection: cfg.indexFrameSelection || 'triplet',
        content_max_frames: cfg.indexContentMaxFrames ?? 12,
        // 旧后端不认识该字段时会被白名单丢弃；默认余弦时不发送，保持旧请求完全一致。
        ...(transnet ? { shot_detection: 'transnetv2' } : {}),
        use_fp16: !!cfg.indexFp16,
      },
    }, 30000);
  }

  async function indexStatus(jobId, { summary = false, resultsLimit } = {}) {
    const query = summary ? '?summary=1' : resultsLimit ? `?results_limit=${encodeURIComponent(resultsLimit)}` : '';
    const path = jobId
      ? `/api/v1/index/jobs/${encodeURIComponent(jobId)}${query}`
      : '/api/v1/index/status';
    const r = await fetchJson(`${Config.baseUrl()}${path}`, {}, 5000);
    if (!r.ok) { const error = new Error(r.data?.error || '任务状态读取失败'); error.status = r.status; throw error; }
    return r.data;
  }

  function cancelIndex(jobId) {
    return post(jobId ? `/api/v1/index/jobs/${encodeURIComponent(jobId)}/cancel` : '/api/v1/index/cancel', {}, 5000);
  }

  async function retryIndex(jobId, idempotencyKey) {
    const r = await post(`/api/v1/index/jobs/${encodeURIComponent(jobId)}/retry`, { idempotency_key: idempotencyKey }, 10000);
    if (!r.ok || !r.data?.job_id) throw Object.assign(new Error(r.data?.error || '重试任务提交失败'), { status: r.status });
    return r.data;
  }

  /**
   * 视觉检索。payload 查询源三选一：
   *   { image_base64 } | { image_path } | { video_path, start_frame?, end_frame? }
   */
  function withSearchScope(body, allowedVideoPaths, options = {}) {
    return { ...body, include_file_copies: options.includeFileCopies !== false,
      ...(allowedVideoPaths == null ? {} : { allowed_video_paths: Array.from(allowedVideoPaths) }) };
  }

  async function searchVisual(payload, indices, threshold, allowedVideoPaths = null, cfg = Config.get(), requestOptions = {}) {
    if (payload.continuation_review && !(await healthInfo())?.capabilities?.continuation_review) {
      throw new Error('请在设置中重启搜索服务，以启用候选开头复核');
    }
    const isScene = payload.start_frame != null || payload.end_frame != null;
    return post('/api/v1/search_visual', withSearchScope({
      ...payload,
      indices,
      threshold,
      top_k: payload.composition ? 300 : 100,
      exclude_self: true,
      relative_margin: cfg.visualMargin,
      scene_aggregation: cfg.visualAgg || 'mean',
      centered: !!cfg.visualCentered,
      query_frames: isScene ? cfg.visualSceneFrames : cfg.visualVideoFrames,
    }, allowedVideoPaths), DEFAULT_TIMEOUT_MS, requestOptions);
  }

  async function jevPost(path, body, capability, requestOptions = {}) {
    const info = requestOptions.jevHealth || await healthInfo();
    if (!info?.capabilities?.[capability]) {
      throw new Error('VideoJev 未就绪，请检查模型目录 ' + (info?.capabilities?.jev_model_path || 'models/VideoJev-2B'));
    }
    const id = require('crypto').randomUUID();
    try {
      return await post(path, { ...body, jev_request_id: id }, LONG_TIMEOUT_MS, requestOptions);
    } catch (error) {
      if (['AbortError', 'TimeoutError'].includes(error.name)) {
        void post('/api/v1/jev/cancel/' + id, {}, 5000).catch(() => {});
      }
      throw error;
    }
  }

  function scoreAesthetics(clips, options) {
    return jevPost('/api/v1/score_aesthetics', { clips }, 'jev_aesthetics', options);
  }

  async function search(query, indices, threshold, allowedVideoPaths = null, cfg = Config.get(), requestOptions = {}) {
    const enabled = !!(cfg.jevRerank ?? cfg.miniRerank);
    const body = withSearchScope({
      query,
      indices,
      threshold,
      start_frame_offset: -2,
      end_frame_offset: 2,
      // 设置页的增强开关（ai_enhance/ai_mode 只在总开关打开时被后端采纳）
      ai_search_enabled: !!cfg.aiEnhance,
      bilingual_search: !!cfg.aiEnhance,
      ai_enhance: !!cfg.aiExpand,
      ai_mode: cfg.aiMode || 'balanced',
      use_jev_rerank: enabled, jev_rerank_top_k: cfg.jevRerankTopK ?? 30,
      jev_rerank_threshold: cfg.jevRerankThreshold ?? 0.6, use_aesthetic_score: enabled && !!cfg.useAestheticScore,
      ...(requestOptions.omitResultGroups ? { omit_result_groups: true } : {}),
      // 后台仓库写入器直接消费对象，独立批量检索使用自己的场景表。
      ...(requestOptions.omitResultGroups && !requestOptions.archiveRequest ? { compact_matches: true } : {}),
      // 用户在搜索前确认/编辑过的 AI 计划；后端校验后直接复用，不再调用 AI。
      ...(cfg.aiEnhance && requestOptions.aiPlan ? { precomputed_plan: requestOptions.aiPlan } : {}),
    }, allowedVideoPaths, requestOptions);
    const response = enabled ? await jevPost('/api/v1/search', body, 'jev_rerank', requestOptions)
      : await post('/api/v1/search', body, DEFAULT_TIMEOUT_MS, requestOptions);
    const data = response.data;
    if (!response.ok || !data?.success || data.match_fields === undefined) return response;
    const fields = data.match_fields;
    if (!Array.isArray(fields) || !fields.length || new Set(fields).size !== fields.length
        || fields.some((key) => typeof key !== 'string' || key === '__proto__') || !Array.isArray(data.matches)) {
      throw new Error('搜索结果字段表无效');
    }
    for (let i = 0; i < data.matches.length; i++) {
      const row = data.matches[i];
      if (!Array.isArray(row) || row.length !== fields.length) throw new Error('搜索结果片段字段数量不一致');
      const match = {};
      for (let j = 0; j < fields.length; j++) match[fields[j]] = row[j];
      data.matches[i] = match;
    }
    delete data.match_fields;
    return response;
  }

  async function searchBatch(indices, items, { signal, archiveRequest } = {}) {
    const batchId = require('crypto').randomUUID();
    const scopes = [];
    const scopeIndices = new Map();
    const requests = items.map(({ allowed_video_paths: paths, ...item }) => {
      if (paths == null) return item;
      if (!scopeIndices.has(paths)) {
        scopeIndices.set(paths, scopes.length);
        scopes.push([...paths]);
      }
      return { ...item, scope_index: scopeIndices.get(paths) };
    });
    const cancel = () => { void post(`/api/v1/search_batch/${batchId}/cancel`, {}, 5000).catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await post('/api/v1/search_batch', { indices, items: requests, scopes, compact: true, batch_id: batchId,
        start_frame_offset: -2, end_frame_offset: 2 }, DEFAULT_TIMEOUT_MS, { signal, archiveRequest });
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /* AI 查询计划预览：只调用改写，不扫描索引。返回 { mode, queries:[{id,text,lang,source,reason,weight}], warnings } */
  async function aiSearchPlan(query, cfg = Config.get(), requestOptions = {}) {
    const r = await post('/ai_search_plan', {
      query,
      index_model: cfg.modelName,
      bilingual_search: !!cfg.aiEnhance,
      ai_enhance: !!cfg.aiExpand,
      ai_mode: cfg.aiMode || 'balanced',
    }, 60000, requestOptions);
    if (!r.ok || r.data?.success !== true || !Array.isArray(r.data.query_plan?.queries)) {
      throw new Error(r.data?.error || 'AI 改写计划获取失败');
    }
    return r.data.query_plan;
  }

  function shutdown() {
    return post('/api/v1/shutdown', {}, 5000, { headers: Service.controlHeaders() });
  }

  function lifecycleAttach(payload = {}) {
    return post('/api/v1/lifecycle/attach', payload, 3000, { headers: Service.controlHeaders() });
  }

  function lifecycleDetach(payload = {}, { keepalive = false } = {}) {
    const headers = Service.controlHeaders();
    if (keepalive && typeof fetch === 'function') {
      return fetch(`${Config.baseUrl()}/api/v1/lifecycle/detach`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(() => null);
    }
    return post('/api/v1/lifecycle/detach', payload, 3000, { headers });
  }

  function describeFrame(payload, requestOptions = {}) {
    return post('/api/v1/describe', { ...payload, keep_model: false }, LONG_TIMEOUT_MS, requestOptions);
  }

  function analyzeShot(match) {
    return post('/api/v1/analyze_shot', { video_path: match.video_path,
      start_frame: match.original_start_frame ?? match.start_frame,
      end_frame: match.original_end_frame ?? match.end_frame }, LONG_TIMEOUT_MS);
  }

  /* 混合检索：文本提示词 × 视觉片段 两路融合。textThreshold 不传时退回配置值 */
  function searchHybrid(query, payload, indices, textThreshold, allowedVideoPaths = null, cfg = Config.get(), requestOptions = {}) {
    return post('/api/v1/search_hybrid', withSearchScope({
      query,
      ...payload,
      indices,
      text_threshold: textThreshold != null ? textThreshold : cfg.threshold,
      visual_threshold: cfg.visualThreshold,
      relative_margin: cfg.visualMargin,
      scene_aggregation: cfg.visualAgg || 'mean',
      centered: !!cfg.visualCentered,
      query_frames: cfg.visualSceneFrames,
      top_k: payload.composition ? 300 : 100,
      exclude_self: true,
      start_frame_offset: -2,
      end_frame_offset: 2,
    }, allowedVideoPaths), DEFAULT_TIMEOUT_MS, requestOptions);
  }

  /* 索引管理：当前库各模型 v2 索引的只读统计（不加载向量） */
  async function indexStats(libraryId) {
    const r = await fetchJson(`${Config.baseUrl()}/api/v1/index/stats?library_id=${encodeURIComponent(libraryId)}`, {}, 60000);
    if (!r.ok || r.data?.success !== true || !Array.isArray(r.data.indexes)) throw new Error(r.data?.error || '索引统计读取失败');
    return r.data.indexes;
  }

  /* 把当前库的一个索引移到后端 indexes/.trash（可手动移回）；任务运行中会被拒绝。 */
  async function trashIndex(libraryId, name) {
    const r = await post('/api/v1/index/trash', { library_id: libraryId, name, confirm: true }, 60000);
    if (!r.ok || r.data?.success !== true) throw new Error(r.data?.error || '索引删除失败');
    return r.data;
  }

  /* 正负样本反馈：positives/negatives 为 [{video_path, start_frame(原始起始帧)}] */
  function searchFeedback(examples, indices, allowedVideoPaths = null, cfg = Config.get(), requestOptions = {}) {
    const rawTopK = Number(requestOptions.topK);
    const topK = Number.isInteger(rawTopK) && rawTopK >= 1 ? Math.min(1000, rawTopK) : 200;
    return post('/api/v1/search_feedback', withSearchScope({
      positives: examples.positives,
      negatives: examples.negatives || [],
      negative_weight: examples.negativeWeight ?? 0.5,
      indices,
      threshold: 0,
      relative_margin: cfg.visualMargin,
      scene_aggregation: cfg.visualAgg || 'mean',
      top_k: topK,
    }, allowedVideoPaths, requestOptions), DEFAULT_TIMEOUT_MS, requestOptions);
  }

  /* 时序组合查询：steps 为 2～4 个文本，按原始帧顺序在同一视频内串联。 */
  function searchSequence(sequence, indices, threshold, allowedVideoPaths = null, cfg = Config.get(), requestOptions = {}) {
    return post('/api/v1/search_sequence', withSearchScope({
      steps: sequence.steps,
      max_gap_seconds: sequence.maxGap,
      indices,
      threshold,
      start_frame_offset: -2,
      end_frame_offset: 2,
      ai_search_enabled: !!cfg.aiEnhance,
      bilingual_search: !!cfg.aiEnhance,
      ai_enhance: !!cfg.aiExpand,
      ai_mode: cfg.aiMode || 'balanced',
    }, allowedVideoPaths), cfg.aiEnhance ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS, requestOptions);
  }

  /* 语义查重：场景向量 → 视频级相似分组（纯 CPU，不加载模型） */
  function dedupScan(indices, threshold) {
    return post('/api/v1/dedup_scan', { indices, threshold });
  }

  /* 查询索引覆盖状态：可搜索路径 + 已检查但无有效场景的跳过路径。 */
  async function indexCoverage(lancePath, previous = null) {
    const url = `${Config.baseUrl()}/api/v1/index/contents?path=${encodeURIComponent(lancePath)}&compact=1`;
    const revision = previous?.coverageRevision;
    const r = await fetchJson(revision ? `${url}&if_revision=${encodeURIComponent(revision)}` : url);
    if (!r.ok || r.data?.success !== true) throw new Error(r.data?.error || '索引覆盖状态读取失败');
    const data = r.data;
    if (data.unchanged === true) {
      if (!revision || revision !== data.coverage_revision) throw new Error('索引覆盖版本不匹配');
      return previous;
    }
    if (!Array.isArray(data.video_paths) || ['skipped_paths', 'failed_paths', 'processed_paths']
      .some((key) => data[key] !== undefined && !Array.isArray(data[key]))) {
      throw new Error('索引覆盖状态格式无效');
    }
    const indexedPaths = data.video_paths || [];
    const skippedPaths = data.skipped_paths || [];
    const failedPaths = data.failed_paths || [];
    return {
      coverageRevision: typeof data.coverage_revision === 'string' ? data.coverage_revision : null,
      indexedPaths,
      skippedPaths,
      failedPaths,
      // 兼容旧服务额外提供的 processed 路径；紧凑响应按三类路径重建并集。
      derivedProcessed: !data.processed_paths,
      get processedPaths() {
        return data.processed_paths || (!skippedPaths.length && !failedPaths.length
          ? indexedPaths : [...new Set([...indexedPaths, ...skippedPaths, ...failedPaths])]);
      },
    };
  }

  async function indexContents(lancePath) {
    return (await indexCoverage(lancePath)).indexedPaths;
  }

  function previewUrl(videoPath, frame) {
    return `${Config.baseUrl()}/get_preview?video_path=${encodeURIComponent(videoPath)}&frame=${frame}`;
  }

  return {
    health, healthInfo, resolveLibrary, associateLibrary, listIndexJobs, listIndexes, listModels, listModelCatalog, downloadModel, deleteModel, startIndex, indexStatus, cancelIndex, retryIndex,
    motion: (clips, analyze = false) => post('/api/v1/clip_motion', { clips, analyze }, LONG_TIMEOUT_MS),
    composition: (reference, candidates, signal) => post('/api/v1/composition', {reference, candidates}, DEFAULT_TIMEOUT_MS, {signal}),
    sceneRows: (index, paths) => post('/api/v1/index/selected-scenes', { index, paths }),
    search, searchBatch, scoreAesthetics, aiSearchPlan, searchVisual, searchHybrid, describeFrame, analyzeShot, shutdown,
    lifecycleAttach, lifecycleDetach,
    dedupScan, indexCoverage, indexContents, previewUrl,
    indexStats, trashIndex, searchFeedback, searchSequence,
  };
})();
