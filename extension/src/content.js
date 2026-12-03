// Hides YouTube videos that carry the "Includes paid promotion" disclosure.
//
// UX:
//  - A video is never shown before it is known to be clean: until its check
//    returns it keeps its slot but is invisible ([data-spb-wait]), so a paid
//    video never appears and then vanishes.
//  - In the home grid, slots freed by hidden videos are refilled from after
//    the next shelf (CSS `order` only), so rows stay full.
//  - If a video cannot be checked, it is shown (fail open).
// Cost:
//  - Zero work and zero requests while the toggle is off.
//  - Only videos on / near screen are checked: anonymous, field-masked,
//    low-priority requests of <= 450 bytes, at most 6 at a time.
//  - On a watch page nothing is sent until the main video can play.
//  - Every answer is cached (paid: 90 days, not paid: 14 days).
(() => {
  'use strict';

  const C = globalThis.SPB_CORE;
  const ROOT = document.documentElement;

  const OUTER = 'ytd-rich-item-renderer,ytd-video-renderer,ytd-compact-video-renderer,ytd-grid-video-renderer';
  const ITEMS = OUTER + ',yt-lockup-view-model';
  const LINK = 'a[href*="watch?v="]';
  const MAX_INFLIGHT = 6;
  const KEY = 'v:';
  const CACHE_SOFT_LIMIT = 5000;

  const cache = new Map(); //   videoId -> encoded verdict (core.encode)
  const skip = new Set(); //    videoIds that could not be judged this page session
  const queue = new Set(); //   videoIds waiting for a probe (insertion order)
  const inflight = new Map(); // videoId -> AbortController
  const visible = new Set(); // unjudged item elements in / near the viewport
  const dirty = new Set(); //   item elements to (re)examine on next frame
  const grids = new Set(); //   rich-grid #contents elements to re-flow on next frame

  let enabled = false;
  let gateOpen = false;
  let gateSeq = 0;
  let useMask = true;
  let backoffMs = 0;
  let backoffUntil = 0;
  let unknownStreak = 0;
  let raf = 0;
  let writes = null;
  let cfg = null;

  const known = (id) => C.decode(cache.get(id));

  // ---------- DOM ----------

  const mo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') {
        const it = r.target.closest(ITEMS);
        if (it) dirty.add(it);
        continue;
      }
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches(ITEMS)) dirty.add(n);
        if (n.firstElementChild) for (const it of n.querySelectorAll(ITEMS)) dirty.add(it);
      }
    }
    // Judge right away: mutation callbacks always run before the next paint,
    // so nothing unjudged is ever painted (a rAF can be a frame late).
    if (dirty.size) flush();
  });

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const el = e.target;
      const id = el.getAttribute('data-spb-vid');
      if (e.isIntersecting) {
        visible.add(el);
        enqueue(id);
      } else {
        visible.delete(el);
        if (!isVisible(id)) queue.delete(id);
      }
    }
    pump();
  }, { rootMargin: '600px 0px' });

  function schedule() {
    if (!raf) raf = requestAnimationFrame(flush);
  }

  function flush() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    for (const el of dirty) examine(el);
    dirty.clear();
    for (const c of grids) reflow(c);
    grids.clear();
  }

  function examine(el) {
    if (!el.isConnected) return;
    let item = el;
    if (item.localName === 'yt-lockup-view-model') item = item.parentElement?.closest(OUTER) || item;

    const a = item.querySelector(LINK);
    const id = a ? C.videoIdFromHref(a.getAttribute('href')) : null;
    if (id === item.getAttribute('data-spb-vid')) return; // unchanged

    // New or recycled element (YouTube reuses item elements for new videos).
    io.unobserve(item);
    visible.delete(item);
    item.removeAttribute('data-spb-paid');
    item.removeAttribute('data-spb-wait');
    markGrid(item);
    if (!id) {
      item.removeAttribute('data-spb-vid');
      return;
    }
    item.setAttribute('data-spb-vid', id);
    const paid = known(id);
    if (paid === true) {
      item.setAttribute('data-spb-paid', '');
    } else if (paid === undefined && !skip.has(id)) {
      // Keep the slot but show nothing until judged (unless checks are paused).
      if (Date.now() >= backoffUntil) item.setAttribute('data-spb-wait', '');
      io.observe(item);
    }
  }

  // Final state for every element showing this video (paid: hidden, else shown).
  function apply(id) {
    const paid = known(id) === true;
    for (const el of document.querySelectorAll(`[data-spb-vid="${id}"]`)) {
      if (paid) el.setAttribute('data-spb-paid', '');
      else el.removeAttribute('data-spb-paid');
      el.removeAttribute('data-spb-wait');
      io.unobserve(el);
      visible.delete(el);
      markGrid(el);
    }
    schedule();
  }

  // Fail open: show everything still waiting (checks are unavailable for now).
  // Elements stay observed, so they are checked again once checks resume.
  function revealWaiting() {
    for (const el of document.querySelectorAll('[data-spb-wait]')) el.removeAttribute('data-spb-wait');
  }

  // ---------- home grid: keep rows full ----------
  // The rich grid is a wrapping flex box of items with full-width shelves
  // (Shorts etc.) in between. Items cannot flow past a shelf, so hiding one
  // leaves a hole at the end of the row before it. Pull the next items from
  // after the shelf into that row with CSS `order`; the DOM is untouched.

  function markGrid(item) {
    const c = item.parentElement;
    if (c && c.id === 'contents' && c.parentElement?.localName === 'ytd-rich-grid-renderer') grids.add(c);
  }

  function reflow(c) {
    const kids = [...c.children];
    if (!enabled || !c.isConnected || !kids.some((k) => k.hasAttribute('data-spb-paid'))) {
      if (c.hasAttribute('data-spb-reflow')) {
        c.removeAttribute('data-spb-reflow');
        for (const k of kids) k.style.removeProperty('order');
      }
      return;
    }
    const perRow = parseInt(getComputedStyle(c.parentElement).getPropertyValue('--ytd-rich-grid-items-per-row'), 10);
    if (!(perRow > 1)) return;
    c.setAttribute('data-spb-reflow', '');
    const isItem = (el) => el.localName === 'ytd-rich-item-renderer';
    const pulled = new Set();
    let inRow = 0; // shown items since the last shelf
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      if (pulled.has(el)) continue;
      el.style.order = String(i * 4);
      if (isItem(el)) {
        if (!el.hasAttribute('data-spb-paid')) inRow++;
        continue;
      }
      let need = inRow % perRow ? perRow - (inRow % perRow) : 0;
      for (let j = i + 1; j < kids.length && need && isItem(kids[j]); j++) {
        if (kids[j].hasAttribute('data-spb-paid')) continue;
        kids[j].style.order = String(i * 4 - 2); // just before the shelf
        pulled.add(kids[j]);
        need--;
      }
      inRow = 0;
    }
  }

  function isVisible(id) {
    for (const el of visible) if (el.getAttribute('data-spb-vid') === id) return true;
    return false;
  }

  function scanAll() {
    for (const el of document.querySelectorAll(ITEMS)) dirty.add(el);
    flush();
  }

  // ---------- probing ----------

  function enqueue(id) {
    if (!id || inflight.has(id) || skip.has(id) || known(id) !== undefined) return;
    queue.add(id);
  }

  function pump() {
    if (!enabled || !gateOpen || Date.now() < backoffUntil) return;
    while (inflight.size < MAX_INFLIGHT && queue.size) {
      const id = queue.values().next().value;
      queue.delete(id);
      probe(id);
    }
  }

  async function probe(id) {
    const ac = new AbortController();
    inflight.set(id, ac);
    let result;
    try {
      result = await request(id, ac.signal);
    } catch {
      result = 'error';
    }
    if (inflight.get(id) === ac) inflight.delete(id);
    if (ac.signal.aborted) return; // navigation or toggle-off; resume() re-queues

    if (result === 'paid' || result === 'clean') {
      unknownStreak = 0;
      backoffMs = 0;
      store(id, result === 'paid');
      apply(id);
    } else if (result === 'unknown') {
      skip.add(id);
      apply(id); // cannot be judged: show it
      if (++unknownStreak >= 5) backoff(); // looks like a bot check: stop asking
    } else {
      backoff();
    }
    pump();
  }

  async function request(id, signal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const masked = useMask;
      const { url, init } = C.buildPlayerRequest(id, getCfg(), masked);
      const res = await fetch(url, { ...init, signal });
      if (res.status === 400 && masked) {
        useMask = false; // field mask rejected: retry once with full response
        continue;
      }
      if (!res.ok) return 'error';
      const json = await res.json();
      if (masked && !json?.playabilityStatus) {
        useMask = false; // mask accepted but stripped what we need
        continue;
      }
      return C.classify(json);
    }
    return 'error';
  }

  function backoff() {
    if (Date.now() < backoffUntil) return; // already backing off
    backoffMs = Math.min(Math.max(backoffMs * 2, 30e3), 15 * 60e3);
    backoffUntil = Date.now() + backoffMs;
    unknownStreak = 0;
    revealWaiting();
    setTimeout(resume, backoffMs);
  }

  function resume() {
    for (const el of visible) enqueue(el.getAttribute('data-spb-vid'));
    pump();
  }

  function getCfg() {
    if (!cfg) {
      try {
        cfg = JSON.parse(ROOT.dataset.spbCfg || 'null');
      } catch {
        cfg = null;
      }
    }
    return cfg || {};
  }

  // Start once the page's InnerTube settings are readable (DOM ready); on a
  // watch page also wait for the main video, so probes never compete with it.
  function openGate() {
    const seq = ++gateSeq;
    gateOpen = false;
    waitDomReady()
      .then(waitMainVideo)
      .then(() => {
        if (seq !== gateSeq || !enabled) return;
        gateOpen = true;
        resume();
      });
  }

  function closeGate() {
    gateSeq++;
    gateOpen = false;
    queue.clear();
    for (const ac of inflight.values()) ac.abort();
    inflight.clear();
  }

  function waitDomReady() {
    if (document.readyState !== 'loading') return Promise.resolve();
    return new Promise((res) => document.addEventListener('DOMContentLoaded', () => res(), { once: true }));
  }

  function waitMainVideo() {
    if (location.pathname !== '/watch') return Promise.resolve();
    const v = document.querySelector('video.html5-main-video');
    if (v && v.readyState >= 3) return Promise.resolve();
    return new Promise((res) => {
      const done = () => {
        clearTimeout(t);
        document.removeEventListener('canplay', on, true);
        res();
      };
      const on = (e) => { if (e.target.matches?.('video.html5-main-video')) done(); };
      const t = setTimeout(done, 2000);
      document.addEventListener('canplay', on, true);
    });
  }

  // ---------- storage ----------

  function store(id, paid) {
    const v = C.encode(paid);
    cache.set(id, v);
    if (!writes) {
      writes = {};
      setTimeout(() => {
        const w = writes;
        writes = null;
        chrome.storage.local.set(w).catch(() => {});
      }, 1000);
    }
    writes[KEY + id] = v;
  }

  function prune(all) {
    const keys = Object.keys(all).filter((k) => k.startsWith(KEY));
    if (keys.length <= CACHE_SOFT_LIMIT) return;
    const day = C.today();
    const fresh = [];
    const drop = [];
    for (const k of keys) (C.decode(all[k], day) === undefined ? drop : fresh).push(k);
    if (fresh.length > CACHE_SOFT_LIMIT) {
      fresh.sort((a, b) => all[a] - all[b]); // oldest first
      drop.push(...fresh.splice(0, fresh.length - CACHE_SOFT_LIMIT * 0.8));
    }
    for (const k of drop) cache.delete(k.slice(KEY.length));
    chrome.storage.local.remove(drop).catch(() => {});
  }

  // ---------- on / off ----------

  function setEnabled(on) {
    if (on === enabled) return;
    enabled = on;
    if (on) {
      ROOT.setAttribute('data-spb-on', '');
      mo.observe(ROOT, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
      scanAll();
      openGate();
    } else {
      ROOT.removeAttribute('data-spb-on');
      mo.disconnect();
      io.disconnect();
      closeGate();
      visible.clear();
      dirty.clear();
      for (const el of document.querySelectorAll('[data-spb-vid]')) {
        el.removeAttribute('data-spb-vid');
        el.removeAttribute('data-spb-paid');
        el.removeAttribute('data-spb-wait');
        markGrid(el);
      }
      for (const c of grids) reflow(c);
      grids.clear();
    }
  }

  document.addEventListener('yt-navigate-start', () => enabled && closeGate());
  document.addEventListener('yt-navigate-finish', () => enabled && openGate());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const k in changes) {
      if (k === 'enabled') {
        setEnabled(changes.enabled.newValue !== false);
      } else if (k.startsWith(KEY) && typeof changes[k].newValue === 'number') {
        const id = k.slice(KEY.length);
        if (cache.get(id) !== changes[k].newValue) {
          cache.set(id, changes[k].newValue); // learned by another tab
          if (enabled) apply(id);
        }
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg === 'spb:stats') {
      reply({ enabled, hidden: enabled ? document.querySelectorAll('[data-spb-paid]').length : 0 });
    }
  });

  chrome.storage.local.get(null).then((all) => {
    for (const k in all) if (k.startsWith(KEY)) cache.set(k.slice(KEY.length), all[k]);
    setEnabled(all.enabled !== false);
    setTimeout(() => prune(all), 10e3);
  });
})();
