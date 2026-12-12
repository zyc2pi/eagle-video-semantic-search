/* 共用 DOM 工具：转义、提示、元素构建与图片懒加载，供各界面模块复用。 */
const Dom = (() => {
  const $ = (id) => document.getElementById(id);

  /* 外部字符串（文件名/标签/查询词）进 innerHTML 前必须转义 */
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  /* 同一时刻只保留一条提示；错误默认多停留一会儿。悬停暂停计时，点击立即关闭，到时淡出后移除。 */
  function toast(message, isError = false, ms = isError ? 5000 : 3500) {
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    const t = document.createElement('div');
    t.className = 'toast' + (isError ? ' error' : '');
    t.setAttribute('role', isError ? 'alert' : 'status');
    t.title = '点击关闭';
    t.textContent = message;
    document.body.appendChild(t);
    let timer = 0;
    const dismiss = () => {
      clearTimeout(timer);
      if (!t.isConnected || t.classList.contains('leaving')) return;
      t.classList.add('leaving');
      setTimeout(() => t.remove(), 200);
    };
    const schedule = (delay) => { clearTimeout(timer); timer = setTimeout(dismiss, delay); };
    // 测试桩等精简节点可能没有事件接口，此时只按时关闭
    t.addEventListener?.('mouseenter', () => clearTimeout(timer));
    t.addEventListener?.('mouseleave', () => schedule(1500));
    t.addEventListener?.('click', dismiss);
    schedule(ms);
  }

  /*
   * 构建元素，文本一律走 textContent，避免拼接 HTML。
   * h('button', { className: 'primary', type: 'button', onclick }, '保存')
   * props: className / text / dataset / style / attrs / on<事件>，其余按属性赋值。
   */
  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'style') Object.assign(node.style, value);
      else if (key === 'attrs') for (const [name, attr] of Object.entries(value)) node.setAttribute(name, attr);
      else if (/^on[a-z]/.test(key) && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node[key] = value;
    }
    for (const child of children.flat(Infinity)) {
      if (child == null || child === false) continue;
      node.append(child instanceof Node ? child : String(child));
    }
    return node;
  }

  /* 通用确认弹窗：body 为字符串或节点数组；确认返回 true，取消/Esc 返回 false。 */
  function confirmDialog({ title, body = [], confirmText = '确认', danger = false } = {}) {
    return new Promise((resolve) => {
      let result = false;
      const dialog = h('dialog', { className: 'warehouse-batch-dialog confirm-dialog' },
        h('h3', { text: title }),
        ...body.map((part) => (part instanceof Node ? part : h('p', { className: 'hint', text: part }))),
        h('div', { className: 'dialog-actions' },
          h('button', { type: 'button', text: '取消', onclick: () => dialog.close() }),
          h('button', { type: 'button', className: danger ? 'primary danger' : 'primary', text: confirmText,
            onclick: () => { result = true; dialog.close(); } })));
      dialog.addEventListener('close', () => { dialog.remove(); resolve(result); });
      /* 点击遮罩取消；弹窗自身带内边距，须按外框判断，避免点到内边距误关 */
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
      });
      document.body.appendChild(dialog);
      dialog.showModal();
      /* 危险操作默认聚焦「取消」，避免回车误删 */
      dialog.querySelector(danger ? '.dialog-actions button:not(.primary)' : '.dialog-actions .primary').focus();
    });
  }

  return { $, esc, toast, h, confirm: confirmDialog };
})();

/* 图片懒加载：进入视口后再交给 ThumbLoader 入队。 */
const LazyLoad = (() => {
  let observer = null;
  const pending = new Map(); // element -> { enqueue, scope }；实际请求统一交给 ThumbLoader。

  function init() {
    if (observer || typeof IntersectionObserver === 'undefined') return;
    observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const img = entry.target;
        const item = pending.get(img);
        if (item) {
          pending.delete(img);
          observer.unobserve(img);
          item.enqueue();
        }
      });
    }, {
      rootMargin: '50px', // 提前 50px 开始加载
      threshold: 0.01,
    });
  }

  function observe(img, enqueue, scope = 'search') {
    init();
    if (!observer) { enqueue(); return; }
    pending.set(img, { enqueue, scope });
    observer.observe(img);
  }

  function unobserve(img) {
    if (observer && img) {
      observer.unobserve(img);
      pending.delete(img);
    }
  }

  function clear(scope = null) {
    if (!observer) return;
    if (!scope || scope === 'all') {
      pending.forEach((_, img) => observer.unobserve(img));
      pending.clear();
      return;
    }
    for (const [img, item] of pending) {
      if (item.scope !== scope) continue;
      observer.unobserve(img);
      pending.delete(img);
    }
  }

  return { observe, unobserve, clear };
})();
