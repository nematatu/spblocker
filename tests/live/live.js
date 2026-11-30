// Live test against the real www.youtube.com (not run in CI: YouTube blocks CI IPs).
//   npm run test:live -- "検索ワード"
//   PROFILE=~/.spb-profile HEADED=1 npm run test:live   (signed in: also tests home)
// 1. Opens a search page with the extension, scrolls through it.
// 2. Clicks a result (in-app navigation) and checks the related-videos sidebar.
// Every verdict is re-checked independently: a full player response must
// contain the overlay text 「プロモーションを含みます」 exactly when the video was hidden.
const { chromium } = require('playwright');
const C = require('../../extension/src/core.js');
const { EXT } = require('../helpers/browser.js');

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
  const loadAt = await page.evaluate(() => window.__loadAt);
  await settle();
  const firstScreen = probes.length;
  await scrollThrough();
  console.log(`search "${query}": ${firstScreen} checked on first screen, ${probes.length} after scrolling`);
  failures += await verify('ytd-search', 'search');
  if (probes[0] && probes[0].start < loadAt) { failures++; console.log('  FAIL: checked before page load'); }

  // 2. Related videos after clicking a result (retry with another result if
  //    YouTube does not render the sidebar for that video)
  const before = probes.length;
  for (let n = 0; n < 3; n++) {
    await page.goto('https://www.youtube.com/results?search_query=' + encodeURIComponent(query), { waitUntil: 'load' });
    await settle();
    await page.locator('ytd-video-renderer:not([data-spb-paid]) a#thumbnail').nth(n).click();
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

  const bytes = probes.filter((p) => p.bytes != null).map((p) => p.bytes);
  console.log(`requests: ${probes.length}, max ${Math.max(0, ...bytes)} B, total ${bytes.reduce((a, b) => a + b, 0)} B, ` +
    `max concurrent ${maxActive}, statuses ${JSON.stringify(probes.reduce((a, p) => ((a[p.status ?? 'aborted'] = (a[p.status ?? 'aborted'] || 0) + 1), a), {}))}`);
  if (maxActive > 2) { failures++; console.log('  FAIL: more than 2 concurrent requests'); }
  if (!probes.length) { failures++; console.log('  FAIL: no requests at all'); }

  await ctx.close();
  console.log(failures ? `FAILED (${failures})` : 'PASSED');
  process.exit(failures ? 1 : 0);
})();
