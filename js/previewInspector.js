/* 预览详情只读展示，播放状态由 Search 持有。 */
const PreviewInspector = (() => {
  /* 素材标签 chips：点击任意标签直接以它为查询词搜索（提纯打的标签由此形成闭环） */
  function renderPreviewTags(match, box) {
    box.innerHTML = '';
    const item = Bridge.itemForPath(match.video_path);
    const tags = (item && Array.isArray(item.tags)) ? item.tags : [];
    // 没有标签时整段隐藏，不占行。
    box.closest('.inspector-tags-section')?.classList.toggle('hidden', !tags.length);
    tags.forEach((tag) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'tag-chip';
      chip.textContent = tag;
      chip.title = `搜索「${tag}」`;
      chip.addEventListener('click', () => {
        const input = document.getElementById('query');
        const btn = document.getElementById('btn-search');
        input.value = tag;
        if (!btn.disabled && !Search.isBusy()) btn.click();
      });
      box.appendChild(chip);
    });
  }

  /* 顶部预览的摘要胶囊：相似度/人工评分 + 所属主题（点击打开主题）。 */
  function renderPreviewSummary(activeMatch, topics, library) {
    const box = document.getElementById('preview-summary');
    if (!box) return;
    box.replaceChildren();
    if (!activeMatch) return;
    const score = document.createElement('span');
    score.className = 'preview-score';
    score.textContent = activeMatch.manualScore
      ? `人工 ${activeMatch.manualScore.value} 分` : `相似度 ${Number(activeMatch.similarity).toFixed(2)}`;
    box.appendChild(score);
    if (!topics) return;
    if (!topics.length) {
      const none = document.createElement('span');
      none.textContent = '未收录到主题';
      box.appendChild(none);
      return;
    }
    const shown = topics.slice(0, 3);
    shown.forEach((topic) => {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = `主题：${topic.name}`; button.title = `打开主题「${topic.name}」`;
      button.addEventListener('click', () => TopicRelations.openTopic(topic.id, library));
      box.appendChild(button);
    });
    if (topics.length > shown.length) {
      const more = document.createElement('span');
      more.textContent = `+${topics.length - shown.length}`;
      more.title = topics.slice(shown.length).map((topic) => topic.name).join('、');
      box.appendChild(more);
    }
  }

  function renderInspectorMembership(activeMatch, topicMembership, topicMembershipStatus) {
    const box = document.getElementById('preview-membership');
    if (!box) return;
    box.replaceChildren();
    if (!activeMatch) { renderPreviewSummary(activeMatch, null, null); return; }
    const topics = topicMembership?.(activeMatch);
    const library = eagle.library.path;
    renderPreviewSummary(activeMatch, topics, library);
    if (!topics || !topics.length) {
      const empty = document.createElement(topics ? 'span' : 'button');
      empty.className = 'hint';
      empty.textContent = topics ? '尚未收录到主题' : topicMembershipStatus;
      if (!topics) {
        empty.type = 'button';
        empty.addEventListener('click', () => TopicRelations.refresh());
      }
      box.appendChild(empty);
      return;
    }
    topics.forEach((topic) => {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = topic.name; button.title = topic.name;
      button.addEventListener('click', () => TopicRelations.openTopic(topic.id, library));
      box.appendChild(button);
    });
  }

  function aestheticDetails(match) {
    return Object.entries(match.aesthetic_details || {}).filter(([, value]) => Number.isFinite(value))
      .map(([key, value]) => key + ' ' + value.toFixed(1)).join(' · ');
  }

  function renderInspectorInfo(match, item) {
    const rating = document.getElementById('preview-rating');
    const details = document.getElementById('preview-details');
    if (!rating || !details) return;
    const stars = Number(item?.star);
    const eagleRating = Number.isInteger(stars) && stars >= 0 && stars <= 5
      ? '★'.repeat(stars) + '☆'.repeat(5 - stars) : '未获取';
    rating.innerHTML = `<dt>Eagle 评分</dt><dd class="inspector-rating-stars">${Dom.esc(eagleRating)}</dd>`
      + `<dt>${match.manualScore ? '人工评分' : '相似度'}</dt><dd>${Dom.esc(match.manualScore?.value ?? Number(match.similarity).toFixed(2))}</dd>`;
    if (Number.isFinite(match.aesthetic_score)) rating.innerHTML +=
      `<dt>美学评分</dt><dd title="${Dom.esc(aestheticDetails(match))}">${match.aesthetic_score.toFixed(1)}</dd>`;
    if (Number.isFinite(match.clip_similarity)) rating.innerHTML +=
      `<dt>初筛相似度</dt><dd>${match.clip_similarity.toFixed(2)}</dd>`;
    const formatDate = (value) => {
      const date = new Date(Number(value));
      return value != null && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '未获取';
    };
    const size = Number(item?.size);
    const duration = Number(item?.duration);
    const rows = [
      ['尺寸', item?.width > 0 && item?.height > 0 ? `${item.width} × ${item.height}` : '未获取'],
      ['片段时长', Number.isFinite(match.duration_seconds) ? `${match.duration_seconds.toFixed(2)} 秒` : match.duration_display || '未获取'],
      ['素材时长', Number.isFinite(duration) && duration > 0 ? `${duration.toFixed(2)} 秒` : '未获取'],
      ['文件大小', Number.isFinite(size) && size > 0 ? `${(size / 1048576).toFixed(2)} MB` : '未获取'],
      ['格式', String(item?.ext || match.video_path?.split('.').pop() || '未获取').toUpperCase()],
      ['帧率', match.fps ? `${match.fps} fps` : '未获取'],
      ['加入日期', formatDate(item?.importedAt)],
      ['修改日期', formatDate(item?.lastModified)],
      ['文件路径', item?.filePath || match.video_path],
    ];
    details.innerHTML = rows.map(([label, value]) => `<dt>${Dom.esc(label)}</dt><dd>${Dom.esc(value)}</dd>`).join('');
  }
  return { renderPreviewTags, renderInspectorMembership, renderInspectorInfo, aestheticDetails };
})();
