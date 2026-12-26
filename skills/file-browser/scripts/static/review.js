/* file-browser · 文档评审模式（客户端）
 *
 * 三件事：渲染后的 Markdown 正文 · 选文字/点段落加评论 · 右侧评论栏列出全部评论。
 * 锚定方式与 Hypothesis / jot 同构：quote + 40 字 prefix + 40 字 suffix + 绝对偏移；
 * 正文改了之后先试偏移，再用 prefix/suffix 消歧重定位。高亮用 CSS Custom Highlight API，
 * 不改正文 DOM。状态由 agent 通过 /api/reviews action=update 改，页面刷新即见。
 */
(function () {
  'use strict';
  const FILE = decodeURIComponent(location.pathname);
  const TYPE_LABEL = { ask: '疑问', change: '改法', del: '删除' };
  const ST_LABEL = { open: '待处理', applied: '已改', answered: '已答', wontfix: '不改' };
  const HL = { open: 'rv-open', answered: 'rv-answered', applied: 'rv-applied', wontfix: 'rv-wontfix' };
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const api = (body) => fetch('/api/reviews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

  const doc = $('#doc'), inner = $('#doc-inner'), side = $('#side'), list = $('#list'), selbtn = $('#selbtn');
  let items = [];          // 全部评论
  let located = new Map(); // id -> Range
  let activeId = null;
  let filter = 'open';
  let pending = null;      // { anchor } 待提交的选区

  /* ───────────────────────── 渲染 ───────────────────────── */
  function render() {
    const md = $('#md').textContent;
    const html = marked.parse(md, { gfm: true, breaks: false });
    inner.innerHTML = html;
    buildToc();
    // 给每个顶层块加「+」（段落级评论入口），列表/引用/代码块整体算一块
    for (const el of inner.children) {
      if (/^(H1|H2|H3|H4|P|UL|OL|BLOCKQUOTE|PRE|TABLE|HR)$/.test(el.tagName)) {
        const btn = document.createElement('span');
        btn.className = 'blk-add'; btn.textContent = '+'; btn.title = '评论这一段';
        btn.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); openCompose(anchorOfBlock(el)); });
        el.classList.add('blk'); el.appendChild(btn);
      }
    }
  }

  /* ───────────────────────── 目录 ───────────────────────── */
  function buildToc() {
    const nav = $('#toc-list'); if (!nav) return;
    const heads = inner.querySelectorAll('h1, h2, h3'); const links = [];
    nav.innerHTML = '';
    heads.forEach((h, i) => {
      if (!h.id) h.id = 'h-' + (i + 1);
      const a = document.createElement('a'); a.href = '#' + h.id; a.textContent = h.textContent; a.className = 'l' + h.tagName[1];
      a.addEventListener('click', (e) => { e.preventDefault(); h.scrollIntoView({ behavior: 'smooth', block: 'start' }); setActiveToc(a); history.replaceState(null, '', '#' + h.id); });
      nav.appendChild(a); links.push([h, a]);
    });
    $('#toc-n').textContent = heads.length ? `${heads.length} 节` : '';
    // 滚动时高亮当前章节
    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((ents) => { for (const en of ents) if (en.isIntersecting) { const hit = links.find(([h]) => h === en.target); if (hit) setActiveToc(hit[1]); } }, { rootMargin: '-10% 0px -80% 0px' });
      for (const [h] of links) io.observe(h);
    }
    if (location.hash) { const h = document.getElementById(decodeURIComponent(location.hash.slice(1))); if (h) setTimeout(() => h.scrollIntoView({ block: 'start' }), 50); }
  }
  function setActiveToc(a) { for (const x of document.querySelectorAll('#toc-list a')) x.classList.toggle('on', x === a); }

  /* ───────────────────────── 文本索引与锚定 ───────────────────────── */
  function index() {
    const nodes = []; let full = '';
    const walker = document.createTreeWalker(inner, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement.closest('.blk-add') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ node: n, start: full.length }); full += n.nodeValue; }
    return { nodes, full };
  }
  function point(ix, offset) { // 偏移 → {node, off}
    const { nodes } = ix; let lo = 0, hi = nodes.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (nodes[mid].start <= offset) lo = mid; else hi = mid - 1; }
    const n = nodes[lo]; return n ? { node: n.node, off: offset - n.start } : null;
  }
  function rangeAt(ix, start, end) {
    const a = point(ix, start), b = point(ix, end); if (!a || !b) return null;
    const r = document.createRange(); r.setStart(a.node, a.off); r.setEnd(b.node, b.off); return r;
  }
  function anchorOfRange(range) {
    const ix = index();
    // container 可能是文本节点（偏移=字符）或元素（偏移=第几个子节点）——后者出现在 selectNodeContents / 整段选择
    const resolve = (c, o) => {
      if (c.nodeType === 3) { for (const n of ix.nodes) if (n.node === c) return n.start + o; return null; }
      // 元素容器：边界在「第 o 个子节点之前」= 该子节点之前所有文本的长度之和（index 按文档序连续）
      let base = null, off = 0;
      for (const n of ix.nodes) {
        if (!c.contains(n.node)) continue;
        if (base === null) base = n.start;
        let p = n.node; while (p.parentNode !== c) p = p.parentNode;
        if (Array.prototype.indexOf.call(c.childNodes, p) < o) off += n.node.length;
      }
      return base === null ? null : base + off;
    };
    const s = resolve(range.startContainer, range.startOffset), e = resolve(range.endContainer, range.endOffset);
    if (s == null || e == null || e <= s) return null;
    const quote = ix.full.slice(s, e); if (!quote.trim()) return null;
    return { quote, prefix: ix.full.slice(Math.max(0, s - 40), s), suffix: ix.full.slice(e, Math.min(ix.full.length, e + 40)), start: s, end: e };
  }
  function anchorOfBlock(el) { const r = document.createRange(); r.selectNodeContents(el); return anchorOfRange(r); }
  function locate(a) {
    const ix = index(); if (!a.quote) return null;
    if (Number.isInteger(a.start) && ix.full.slice(a.start, a.end) === a.quote) return rangeAt(ix, a.start, a.end);
    // 用 prefix / suffix 给所有候选打分，取最高
    let best = null, bestScore = -1, i = 0;
    while ((i = ix.full.indexOf(a.quote, i)) !== -1) {
      let score = 0;
      const pre = ix.full.slice(Math.max(0, i - a.prefix.length), i), suf = ix.full.slice(i + a.quote.length, i + a.quote.length + a.suffix.length);
      if (pre === a.prefix) score += 2; else if (a.prefix && pre.endsWith(a.prefix.slice(-8))) score += 1;
      if (suf === a.suffix) score += 2; else if (a.suffix && suf.startsWith(a.suffix.slice(0, 8))) score += 1;
      if (score > bestScore) { bestScore = score; best = i; }
      i += 1;
    }
    return best == null ? null : rangeAt(ix, best, best + a.quote.length);
  }
  function reLocateAll() {
    located = new Map();
    for (const it of items) { const r = locate(it.anchor); if (r) located.set(it.id, r); }
    paintHighlights();
  }
  function paintHighlights() {
    if (typeof CSS === 'undefined' || !('highlights' in CSS)) return;
    const groups = {};
    for (const it of items) {
      const r = located.get(it.id); if (!r) continue;
      const key = it.id === activeId ? 'rv-active' : (HL[it.status] || 'rv-open');
      (groups[key] = groups[key] || new Highlight()).add(r);
    }
    for (const k of ['rv-open', 'rv-answered', 'rv-applied', 'rv-wontfix', 'rv-active']) CSS.highlights.set(k, groups[k] || new Highlight());
  }
  function scrollTo(it, flash = true) {
    const r = located.get(it.id); if (!r) return;
    const el = r.startContainer.parentElement; el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (flash) { el.style.transition = 'background .3s'; el.style.background = '#fff7d6'; setTimeout(() => { el.style.background = ''; }, 900); }
  }

  /* ───────────────────────── 侧栏 ───────────────────────── */
  function renderSide() {
    const visible = items.filter((it) => filter === 'all' || (filter === 'open' ? it.status === 'open' : it.status !== 'open'));
    $('#n-open').textContent = items.filter((it) => it.status === 'open').length;
    $('#n-all').textContent = items.length;
    list.innerHTML = '';
    if (!visible.length) {
      list.innerHTML = `<div class="empty">${items.length ? '这个筛选下没有评论' : '拖选正文一段文字，或点段落右侧的 <b>+</b><br>就可以评论；评论会列在这里，并高亮在正文上'}</div>`;
    }
    for (const it of visible) {
      const card = document.createElement('div');
      card.className = 'card' + (String(it.id) === String(activeId) ? ' active' : '') + (it.status !== 'open' ? ' dim' : '');
      card.dataset.id = it.id;
      card.innerHTML = `
        <div class="row"><span class="badge ${it.type}">${TYPE_LABEL[it.type] || it.type}</span>
          <span class="st ${located.has(it.id) ? it.status : 'lost'}">${located.has(it.id) ? (ST_LABEL[it.status] || it.status) : '正文已变·未定位'}</span>
          <span>${esc(it.ts || '').slice(5, 16)}</span>${it.status === 'open' ? '<span class="act" data-act="del">删除</span>' : ''}</div>
        ${it.type !== 'del' && it.anchor && it.anchor.quote ? `<div class="quote">「${esc(it.anchor.quote)}」</div>` : ''}
        ${it.text ? `<div class="text">${esc(it.text)}</div>` : ''}`;
      card.addEventListener('click', (e) => {
        if (e.target.dataset.act === 'del') { e.stopPropagation(); if (confirm('删除这条评论？')) api({ action: 'delete', file: FILE, id: it.id }).then(load); return; }
        setActive(it.id);
      });
      list.appendChild(card);
    }
  }
  function setActive(id) {
    activeId = id; paintHighlights();
    for (const c of list.children) c.classList.toggle('active', String(c.dataset.id) === String(id));
    const it = items.find((x) => x.id === id); if (it) { scrollTo(it); const card = list.querySelector(`[data-id="${id}"]`); card && card.scrollIntoView({ block: 'nearest' }); }
  }
  function openCompose(anchor) {
    closeCompose(); if (!anchor) return;
    pending = { anchor };
    const box = document.createElement('div'); box.className = 'compose'; box.id = 'compose';
    box.innerHTML = `
      <div class="row"><b>新评论</b><span class="sp" style="flex:1"></span><span class="act" id="compose-x" style="cursor:pointer">取消</span></div>
      <div class="q">${esc(anchor.quote.length > 300 ? anchor.quote.slice(0, 300) + '…' : anchor.quote)}</div>
      <div class="seg">
        <label><input type="radio" name="rvt" value="ask" checked><span>疑问</span></label>
        <label><input type="radio" name="rvt" value="change"><span>改法</span></label>
        <label><input type="radio" name="rvt" value="del"><span>删除</span></label>
      </div>
      <textarea placeholder="疑问：哪里没看懂 / 为什么这样写&#10;改法：希望改成什么（越具体越好）&#10;删除：直接保存，不用写"></textarea>
      <div class="foot"><span>Enter 保存 · Shift+Enter 换行</span><span class="sp"></span><button class="btn pri" id="compose-save">保存</button></div>`;
    $('#side-head').after(box);
    const ta = $('textarea', box), save = $('#compose-save');
    const submit = () => {
      const text = ta.value.trim(), type = box.querySelector('input[name=rvt]:checked').value;
      if (!text && type !== 'del') { ta.focus(); return; }
      api({ action: 'add', file: FILE, type, text, anchor: pending.anchor }).then(() => { closeCompose(); load(); });
    };
    save.addEventListener('click', submit);
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
    $('#compose-x', box).addEventListener('click', closeCompose);
    ta.focus();
  }
  function closeCompose() { const b = $('#compose'); if (b) b.remove(); pending = null; }
  function load() {
    fetch('/api/reviews?file=' + encodeURIComponent(FILE)).then((r) => r.json()).then((d) => { items = d; reLocateAll(); renderSide(); });
  }

  /* ───────────────────────── 选区 → 浮动按钮 ───────────────────────── */
  function onSelection() {
    setTimeout(() => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !inner.contains(sel.anchorNode)) { selbtn.style.display = 'none'; return; }
      pending = { anchor: anchorOfRange(sel.getRangeAt(0)) };
      if (!pending.anchor) { selbtn.style.display = 'none'; return; }
      const r = sel.getRangeAt(0).getBoundingClientRect();
      selbtn.style.display = 'block'; selbtn.style.left = (r.right + window.scrollX - 60) + 'px'; selbtn.style.top = (r.bottom + window.scrollY + 6) + 'px';
    }, 10);
  }
  selbtn.addEventListener('mousedown', (e) => { e.preventDefault(); openCompose(pending && pending.anchor); getSelection().removeAllRanges(); selbtn.style.display = 'none'; });
  document.addEventListener('selectionchange', onSelection);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeCompose(); selbtn.style.display = 'none'; } });

  // 点正文：命中某条评论的高亮 → 侧栏定位；否则取消选中态
  function caretFrom(x, y) {
    if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
    if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); const r = document.createRange(); r.setStart(p.offsetNode, p.offset); r.collapse(true); return r; }
    return null;
  }
  doc.addEventListener('click', (e) => {
    if (e.target.closest('.blk-add')) return;
    const c = caretFrom(e.clientX, e.clientY); if (!c) return;
    for (const [id, r] of located) if (r.isPointInRange(c.startContainer, c.startOffset)) { setActive(id); return; }
  });
  doc.addEventListener('scroll', () => { selbtn.style.display = 'none'; });

  // 筛选
  for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => {
    filter = t.dataset.f; for (const x of document.querySelectorAll('.tab')) x.classList.toggle('on', x === t); renderSide();
  });

  render(); load();
})();
