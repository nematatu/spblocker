// Live test against the real www.youtube.com (not run in CI: YouTube blocks CI IPs).
//   npm run test:live -- "検索ワード"
//   PROFILE=~/.spb-profile HEADED=1 npm run test:live   (signed in: also tests home)
// 1. Opens a search page with the extension, scrolls through it.
// 2. Clicks a result (in-app navigation) and checks the related-videos sidebar.
// Every verdict is re-checked independently: a full player response must
// contain the overlay text 「プロモーションを含みます」 exactly when the video was hidden.
const { chromium } = require('playwright');
const C = require('../../extension/src/core.js');
const { EXT, extensionId } = require('../helpers/browser.js');

const query = process.argv[2] || 'ガジェット 提供 レビュー';
const channel = process.env.CHANNEL || '@kajikaji';
const playVideo = process.env.PLAY_VIDEO || 'dQw4w9WgXcQ'; // a video that reliably plays
const profile = process.env.PROFILE || ''; // a Chrome profile dir you are signed in to (for home)
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;

(async () => {
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: !process.env.HEADED,
    locale: 'ja-JP',
    viewport: { width: 1280, height: 900 },
    ...(proxy ? { proxy: { server: proxy }, ignoreHTTPSErrors: true } : {}),
    args: ['--autoplay-policy=no-user-gesture-required', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.addInitScript(() => {
    addEventListener('load', () => { window.__loadAt = Date.now(); });
    document.addEventListener('yt-navigate-finish', () => { window.__navAt = Date.now(); window.__canplayAt = 0; });
    document.addEventListener('canplay', (e) => {
      if (e.target.matches?.('video.html5-main-video') && !window.__canplayAt) window.__canplayAt = Date.now();
    }, true);

    // Screen monitor, sampled right after every paint:
    //  painted: video ids that were actually visible on screen
    //  blank:   how long an on-screen slot stayed empty waiting for its check
    const mon = window.__mon = { painted: new Set(), paid: new Set(), blankSince: new Map(), blank: [] };
    const SEL = 'ytd-rich-item-renderer,ytd-video-renderer,ytd-compact-video-renderer,ytd-grid-video-renderer,yt-lockup-view-model';
    const OUTER = 'ytd-rich-item-renderer,ytd-video-renderer,ytd-compact-video-renderer,ytd-grid-video-renderer';
    const check = () => {
      if (document.documentElement.hasAttribute('data-spb-on')) {
        const now = performance.now();
        for (const el of document.querySelectorAll(SEL)) {
          if (el.localName === 'yt-lockup-view-model' && el.parentElement?.closest(OUTER)) continue;
          const href = el.querySelector('a[href^="/watch?v="]')?.getAttribute('href') || '';
          const id = (href.match(/v=([\w-]{11})/) || [])[1];
          if (!id || href.includes('list=')) continue;
          if (el.hasAttribute('data-spb-paid')) mon.paid.add(id);
          const r = el.getBoundingClientRect();
          const onScreen = r.height > 0 && r.bottom > 0 && r.top < innerHeight;
          if (!onScreen) continue;
          if (getComputedStyle(el).visibility === 'hidden') {
            if (!mon.blankSince.has(id)) mon.blankSince.set(id, now);
          } else {
            mon.painted.add(id);
            if (mon.blankSince.has(id)) { mon.blank.push([now - mon.blankSince.get(id), location.pathname === '/watch' ? (window.__canplayAt ? 'watch (video played)' : 'watch (video did not play here)') : location.pathname.split('/')[1] || 'home']); mon.blankSince.delete(id); }
          }
        }
      }
      requestAnimationFrame(() => setTimeout(check, 0));
    };
    requestAnimationFrame(() => setTimeout(check, 0));
  });

  // The extension's requests are the ones carrying the field mask (seen via CDP,
  // which, unlike page events, never misses a request).
  const probes = [];
  const byReq = new Map();
  let active = 0, maxActive = 0;
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', (e) => {
    if (!e.request.url.includes('/youtubei/v1/player') || !e.request.headers['X-Goog-FieldMask']) return;
    const p = { id: JSON.parse(e.request.postData || '{}').videoId, start: Date.now(), bytes: 0 };
    probes.push(p);
    byReq.set(e.requestId, p);
    maxActive = Math.max(maxActive, ++active);
  });
  cdp.on('Network.responseReceived', (e) => { const p = byReq.get(e.requestId); if (p) p.status = e.response.status; });
  cdp.on('Network.dataReceived', (e) => { const p = byReq.get(e.requestId); if (p) p.bytes += e.dataLength; });
  const done = (e) => { const p = byReq.get(e.requestId); if (p && !p.end) { p.end = Date.now(); active--; } };
  cdp.on('Network.loadingFinished', done);
  cdp.on('Network.loadingFailed', done);

  async function settle() { // until no probe started or finished for 3 s
    let last = -1, since = Date.now();
    while (Date.now() - since < 3000) {
      const sig = probes.length * 1000 + probes.filter((p) => p.end).length;
      if (sig !== last) { last = sig; since = Date.now(); }
      await page.waitForTimeout(250);
    }
  }

  // Collect the screen monitor's data before each full page load resets it.
  const screen = { painted: new Set(), paid: new Set(), blank: [] };
  async function harvest() {
    const m = await page.evaluate(() => window.__mon && ({ painted: [...__mon.painted], paid: [...__mon.paid], blank: __mon.blank })).catch(() => null);
    if (!m) return;
    m.painted.forEach((x) => screen.painted.add(x));
    m.paid.forEach((x) => screen.paid.add(x));
    screen.blank.push(...m.blank);
  }
  const _goto = page.goto.bind(page);
  page.goto = async (...a) => { await harvest(); return _goto(...a); };

  async function scrollThrough() { // like a reader would, then wait for the checks
    await settle();
    for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 800); await page.waitForTimeout(400); }
    await settle();
  }

  async function verify(scope, label) {
    const items = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((el) => ({
      id: el.getAttribute('data-spb-vid'),
      hidden: getComputedStyle(el).display === 'none',
      title: (el.querySelector('#video-title, h3')?.textContent || '').trim().slice(0, 40),
    })), `${scope} [data-spb-vid]`);
    const visitorData = await page.evaluate(() => window.ytcfg?.get('INNERTUBE_CONTEXT')?.client?.visitorData);
    const judged = new Set(probes.filter((p) => p.status === 200).map((p) => p.id));
    let agree = 0, disagree = 0, notReached = 0, unverifiable = 0;
    for (const it of items) {
      if (!judged.has(it.id) && !it.hidden) { notReached++; continue; } // never came near the screen
      const body = JSON.parse(C.buildPlayerRequest(it.id, { visitorData }, false).init.body);
      const text = await page.evaluate(async (b) => (await fetch('/youtubei/v1/player?prettyPrint=false', {
        method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: b,
      })).text(), JSON.stringify(body));
      if (!text.includes('"status":"OK"')) { unverifiable++; continue; }
      if (/プロモーションを含みます|Includes paid promotion/.test(text) === it.hidden) agree++;
      else { disagree++; console.log(`  MISMATCH ${it.id} hidden=${it.hidden} ${it.title}`); }
    }
    console.log(`${label}: ${items.length} videos, ${items.filter((i) => i.hidden).length} hidden; ` +
      `independent check ${agree} agree / ${disagree} disagree` +
      (notReached ? ` / ${notReached} below the scrolled area` : '') +
      (unverifiable ? ` / ${unverifiable} unverifiable (YouTube refused the check)` : ''));
    for (const i of items.filter((x) => x.hidden)) console.log(`  hidden: ${i.title}`);
    if (!agree) { console.log(`  FAIL: nothing on ${label} was verified`); return 1; }
    return disagree;
  }

  let failures = 0;

  if (profile) { // first run: sign in to YouTube in the window that opens (kept in PROFILE)
    await page.goto('https://www.youtube.com/', { waitUntil: 'load' });
    if (!(await page.$('#avatar-btn'))) {
      console.log('Sign in to YouTube in the browser window (waiting up to 5 min)...');
      await page.waitForSelector('#avatar-btn', { timeout: 300000 });
    }
  }

  // 1. Search results
  await page.goto('https://www.youtube.com/results?search_query=' + encodeURIComponent(query), { waitUntil: 'load' });
  await settle();
  const firstScreen = probes.length;
  await scrollThrough();
  console.log(`search "${query}": ${firstScreen} checked on first screen, ${probes.length} after scrolling`);
  failures += await verify('ytd-search', 'search');

  // 2. Related videos after clicking a result (retry with another result if
  //    YouTube does not render the sidebar for that video)
  const before = probes.length;
  for (let n = 0; n < 3; n++) {
    await page.goto('https://www.youtube.com/results?search_query=' + encodeURIComponent(query), { waitUntil: 'load' });
    await settle();
    try { await page.locator('ytd-search ytd-video-renderer:not([data-spb-paid]):not([data-spb-wait]) a#thumbnail').filter({ visible: true }).nth(n).click({ timeout: 15000 }); }
    catch (e) {
      console.log('DEBUG', page.url(), await page.evaluate(() => [...document.querySelectorAll('ytd-video-renderer')].slice(0, 8).map((x) => `${x.closest('ytd-search') ? 'S' : '-'} vid=${x.getAttribute('data-spb-vid')} p=${x.hasAttribute('data-spb-paid')} w=${x.hasAttribute('data-spb-wait')} vis=${getComputedStyle(x).visibility} r=${JSON.stringify(x.getBoundingClientRect().toJSON())} th=${!!x.querySelector('a#thumbnail')}`).join('\n')));
      await page.screenshot({ path: process.env.SHOT + '.dbg.png' }); throw e;
    }
    if (await page.waitForSelector('#secondary [data-spb-vid]', { timeout: 15000 }).then(() => true, () => false)) break;
    console.log(`  (sidebar did not load for result ${n + 1}, trying another)`);
  }
  await settle();
  console.log(`watch page: ${probes.length - before} checked`);
  failures += await verify('#secondary', 'related videos');

  // 3. While a video starts playing, the extension must stay silent.
  await page.goto('https://www.youtube.com/results?search_query=' + playVideo, { waitUntil: 'load' });
  await settle();
  await page.click(`ytd-video-renderer a#thumbnail[href*="${playVideo}"]`);
  const played = await page.waitForFunction(() => window.__canplayAt && document.querySelector('video.html5-main-video').currentTime > 0.5,
    null, { timeout: 20000 }).then(() => true, () => false);
  await settle();
  const { navAt, canplayAt } = await page.evaluate(() => ({ navAt: window.__navAt, canplayAt: window.__canplayAt }));
  const watchProbes = probes.filter((p) => p.start >= navAt);
  const early = watchProbes.filter((p) => p.start < canplayAt).length;
  if (!played) { failures++; console.log(`playback: FAIL video ${playVideo} did not play`); }
  else {
    console.log(`playback: video playable ${canplayAt - navAt} ms after navigation; ${watchProbes.length} checks, ` +
      `first ${watchProbes[0] ? watchProbes[0].start - canplayAt + ' ms after it' : '-'}, ${early} before it`);
    if (early) { failures++; console.log('  FAIL: checked while the video was loading'); }
  }

  // 4. Channel videos tab (same grid as home)
  await page.goto(`https://www.youtube.com/${channel}/videos`, { waitUntil: 'load' });
  await scrollThrough();
  failures += await verify('ytd-browse:not([hidden])', `channel ${channel}`);

  // 5. Home. Recommendations only exist when signed in (PROFILE=...).
  await page.goto('https://www.youtube.com/', { waitUntil: 'load' });
  await page.waitForTimeout(3000);
  await scrollThrough();
  const homeItems = await page.evaluate(() => document.querySelectorAll('ytd-browse:not([hidden]) ytd-rich-item-renderer').length);
  if (homeItems) failures += await verify('ytd-browse:not([hidden])', 'home');
  else { failures++; console.log('home: NOT TESTED - no recommendations (not signed in; run with PROFILE=<signed-in profile dir>)'); }

  // 6. Screen: no paid video was ever visible; how long slots stayed blank.
  await harvest();
  const flashed = [...screen.painted].filter((id) => screen.paid.has(id));
  const stat = (list) => {
    const b = list.map((x) => x[0]).sort((x, y) => x - y);
    const q = (f) => Math.round(b[Math.min(b.length - 1, Math.floor(b.length * f))] || 0);
    return `${b.length} slots, median ${q(0.5)} ms, p90 ${q(0.9)} ms, max ${q(1)} ms`;
  };
  console.log(`screen: ${screen.paid.size} paid videos hidden, ${flashed.length} of them ever visible; on-screen blank: ${stat(screen.blank)}`);
  for (const where of new Set(screen.blank.map((x) => x[1]))) console.log(`  blank on ${where}: ${stat(screen.blank.filter((x) => x[1] === where))}`);
  if (flashed.length) { failures++; console.log('  FAIL: paid videos were visible before being hidden', flashed); }

  // 7. Home grid layout around a Shorts shelf (the paid verdict here is injected).
  let target = null;
  for (let n = 0; n < 4 && !target; n++) { // the shelf is not on every home load
    await page.goto('https://www.youtube.com/', { waitUntil: 'load' });
    await settle();
    target = await page.evaluate(() => {
      const kids = [...(document.querySelector('ytd-browse:not([hidden]) ytd-rich-grid-renderer > #contents')?.children || [])];
      const shelf = kids.findIndex((k) => k.localName === 'ytd-rich-section-renderer');
      const before = kids.slice(0, Math.max(shelf, 0)).reverse().find((k) => k.getAttribute('data-spb-vid') && !k.hasAttribute('data-spb-paid'));
      return shelf > 0 && before ? before.getAttribute('data-spb-vid') : null;
    });
  }
  if (!target) { failures++; console.log('home layout: NOT TESTED - no shelf on home'); }
  else {
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extensionId()}/popup/popup.html`);
    await popup.evaluate(([id, v]) => chrome.storage.local.set({ ['v:' + id]: v }), [target, C.encode(true)]);
    await popup.close();
    await page.waitForTimeout(500);
    const rows = await page.evaluate(() => {
      const grid = document.querySelector('ytd-browse:not([hidden]) ytd-rich-grid-renderer');
      const perRow = parseInt(getComputedStyle(grid).getPropertyValue('--ytd-rich-grid-items-per-row'), 10);
      const shelfTop = grid.querySelector('#contents > ytd-rich-section-renderer').getBoundingClientRect().top;
      const tops = [...grid.querySelectorAll('#contents > ytd-rich-item-renderer')]
        .filter((e) => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().top < shelfTop)
        .map((e) => Math.round(e.getBoundingClientRect().top));
      const counts = Object.values(tops.reduce((m, t) => ((m[t] = (m[t] || 0) + 1), m), {}));
      return { perRow, counts };
    });
    const full = rows.counts.every((n) => n === rows.perRow);
    console.log(`home layout: hid a video right before the Shorts shelf (injected verdict); rows above the shelf: ` +
      `${JSON.stringify(rows.counts)} of ${rows.perRow} -> ${full ? 'full' : 'GAP'}`);
    await page.screenshot({ path: process.env.SHOT || require('node:os').tmpdir() + '/spb-home-layout.png' });
    if (!full) failures++;
  }

  const bytes = probes.filter((p) => p.bytes != null).map((p) => p.bytes);
  console.log(`requests: ${probes.length}, max ${Math.max(0, ...bytes)} B, total ${bytes.reduce((a, b) => a + b, 0)} B, ` +
    `max concurrent ${maxActive}, statuses ${JSON.stringify(probes.reduce((a, p) => ((a[p.status ?? 'aborted'] = (a[p.status ?? 'aborted'] || 0) + 1), a), {}))}`);
  if (maxActive > 6) { failures++; console.log('  FAIL: more than 6 concurrent requests'); }
  if (!probes.length) { failures++; console.log('  FAIL: no requests at all'); }

  await ctx.close();
  console.log(failures ? `FAILED (${failures})` : 'PASSED');
  process.exit(failures ? 1 : 0);
})();
