// End-to-end: the real unpacked extension in Chromium, against a fake
// www.youtube.com whose DOM mirrors the real renderers and whose
// /youtubei/v1/player endpoint is mocked.
const test = require('node:test');
const assert = require('node:assert/strict');
const { vid, page: html, T, homeGrid } = require('../helpers/fixtures.js');
const { FakeYouTube, launch, waitFor, sleep, extensionId, hiddenIds, shownLinks } = require('../helpers/browser.js');

const P = (n) => vid('P', n); // paid (current format)
const L = (n) => vid('L', n); // paid (legacy format)
const C = (n) => vid('C', n); // not paid
const U = (n) => vid('U', n); // not judgeable

async function setup(t, pageOpts, { viewport, configure } = {}) {
  const fake = new FakeYouTube();
  configure?.(fake);
  fake.pages['*'] = html(pageOpts);
  const ctx = await launch(fake, { viewport });
  t.after(() => ctx.close());
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.addInitScript(() => {
    addEventListener('load', () => { window.__loadAt = Date.now(); });
    // Flash monitor: after every paint, note any paid video (id P…/L…) that
    // was actually on screen while the extension is on.
    window.__flash = new Set();
    const check = () => {
      if (document.documentElement.hasAttribute('data-spb-on')) {
        for (const a of document.querySelectorAll('a[href^="/watch?v="]')) {
          const id = (a.getAttribute('href').match(/v=([\w-]{11})/) || [])[1];
          if (!id || !/^[PL]/.test(id) || /list=/.test(a.getAttribute('href'))) continue;
          if (a.getClientRects().length && getComputedStyle(a).visibility !== 'hidden') window.__flash.add(id);
        }
      }
      requestAnimationFrame(() => setTimeout(check, 0));
    };
    requestAnimationFrame(() => setTimeout(check, 0));
  });
  return { fake, ctx, page };
}

const flashes = (page) => page.evaluate(() => [...window.__flash].sort());
const waiting = (page) => page.evaluate(() => document.querySelectorAll('[data-spb-wait]').length);

test('hides paid videos in every feed renderer and leaves everything else alone', async (t) => {
  const items = [
    ['rich', P(1)], ['rich', C(1)], ['richOld', L(2)], ['search', P(3)], ['search', C(3)],
    ['compact', P(4)], ['grid', P(5)], ['lockup', P(6)], ['lockup', C(6)],
    ['shorts', P(7)], ['mix', P(8)], ['ad', P(9)],
  ];
  const { fake, page } = await setup(t, { items, slowImage: true }, {
    viewport: { width: 1280, height: 3000 },
    configure: (f) => { f.slowMs = 1200; },
  });
  await page.goto('https://www.youtube.com/');

  const expectedProbes = [P(1), C(1), L(2), P(3), C(3), P(4), P(5), P(6), C(6)].sort();
  await waitFor(() => fake.requests.length === expectedProbes.length && fake.active === 0, { message: 'all probes' });
  await waitFor(async () => (await hiddenIds(page)).length === 6, { message: 'paid hidden' });

  assert.deepEqual(await hiddenIds(page), [P(1), L(2), P(3), P(4), P(5), P(6)].sort());
  assert.deepEqual(fake.ids().sort(), expectedProbes, 'shorts, mixes and ads are never probed');

  // The outer feed item is hidden (not just the inner lockup), so no empty slot remains.
  const tag = await page.evaluate((id) => document.querySelector(`[data-spb-vid="${id}"]`).localName, P(1));
  assert.equal(tag, 'ytd-rich-item-renderer');

  const shown = await shownLinks(page);
  for (const id of [C(1), C(3), C(6)]) assert.ok(shown.some((h) => h.includes(id)), `${id} stays visible`);
  for (const kind of ['/shorts/', 'list=RD', 'googleadservices']) assert.ok(shown.some((h) => h.includes(kind)), `${kind} stays visible`);

  assert.deepEqual(await flashes(page), [], 'no paid video was ever painted');

  // Starts as soon as the DOM is ready, not after slow subresources (window load).
  const loadAt = await page.evaluate(() => window.__loadAt);
  assert.ok(fake.requests[0].t < loadAt, 'first check does not wait for window load');

  // Request shape: anonymous, field-masked, ANDROID, page language.
  for (const r of fake.requests) {
    assert.equal(r.headers.cookie, undefined, 'no cookies are sent');
    assert.ok(r.headers['x-goog-fieldmask'], 'field mask requested');
    assert.equal(r.body.context.client.clientName, 'ANDROID');
    assert.equal(r.body.context.client.hl, 'ja');
    assert.equal(r.body.context.client.visitorData, 'VISITOR123');
  }
  assert.ok(fake.maxActive <= 6, `at most 6 concurrent probes (saw ${fake.maxActive})`);
});

test('only probes videos on or near the screen', async (t) => {
  const items = Array.from({ length: 80 }, (_, i) => ['search', i % 4 === 0 ? P(i) : C(i)]);
  const { fake, page } = await setup(t, { items });
  await page.goto('https://www.youtube.com/results?search_query=review');
  await waitFor(() => fake.requests.length > 0 && fake.active === 0, { message: 'first probes' });
  await sleep(800);

  const firstScreen = fake.requests.length;
  assert.ok(firstScreen <= 12, `probed ${firstScreen} of 80 (only the first screen + margin)`);

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await waitFor(() => fake.requests.length > firstScreen && fake.active === 0, { message: 'probes at bottom' });
  await sleep(500);
  assert.ok(fake.requests.length < 30, `jumping to the bottom skipped the middle (${fake.requests.length} probes)`);
  assert.ok(fake.ids().includes(C(79)), 'last item was probed');
  assert.equal(new Set(fake.ids()).size, fake.requests.length, 'no video probed twice');
  assert.ok(fake.maxActive <= 6);
  assert.deepEqual(await flashes(page), [], 'no paid video was ever painted while scrolling');
});

test('remembers answers: a reload makes zero requests and hides before paint', async (t) => {
  const items = [['search', P(1)], ['search', C(2)], ['search', L(3)], ['search', C(4)]];
  const { fake, page } = await setup(t, { items });
  await page.goto('https://www.youtube.com/');
  await waitFor(async () => (await hiddenIds(page)).length === 2, { message: 'hidden' });
  await sleep(1300); // cache write is batched (1 s)

  const before = fake.requests.length;
  assert.equal(before, 4);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const atDomReady = await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(
    [...document.querySelectorAll('[data-spb-paid]')].map((e) => e.getAttribute('data-spb-vid')).sort(),
  ))));
  assert.deepEqual(atDomReady, [P(1), L(3)].sort(), 'hidden from cache on the first frame');
  await sleep(1500);
  assert.equal(fake.requests.length, before, 'no new requests after reload');
});

test('toggle off restores everything and stops all requests; toggle on re-hides from cache', async (t) => {
  const items = [['search', P(1)], ['search', C(2)]];
  const { fake, ctx, page } = await setup(t, { items });
  await page.goto('https://www.youtube.com/');
  await waitFor(async () => (await hiddenIds(page)).length === 1, { message: 'hidden' });

  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extensionId()}/popup/popup.html`);
  assert.equal(await popup.isChecked('#toggle'), true);

  // The content script answers the popup's stats query.
  const stats = await popup.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      try { return await chrome.tabs.sendMessage(tab.id, 'spb:stats'); } catch {}
    }
    return null;
  });
  assert.deepEqual(stats, { enabled: true, hidden: 1 });

  await popup.click('#toggle');
  assert.equal(await popup.textContent('#status'), 'オフ');
  await waitFor(() => page.evaluate(() => !document.documentElement.hasAttribute('data-spb-on')), { message: 'off' });
  assert.deepEqual(await hiddenIds(page), []);
  assert.ok((await shownLinks(page)).some((h) => h.includes(P(1))), 'paid video visible again');

  // While off: new videos cause no traffic.
  const count = fake.requests.length;
  await page.evaluate((h) => document.querySelector('#contents').insertAdjacentHTML('afterbegin', h), T.search(P(50)));
  await sleep(800);
  assert.equal(fake.requests.length, count, 'no requests while off');

  await popup.click('#toggle');
  await waitFor(async () => (await hiddenIds(page)).length === 2, { message: 're-hidden' });
  assert.deepEqual(await hiddenIds(page), [P(1), P(50)].sort());
  assert.equal(fake.requests.length, count + 1, 'only the new video was probed; P1 came from cache');
});

test('re-evaluates items that YouTube recycles for a different video', async (t) => {
  const { fake, page } = await setup(t, { items: [['search', C(1)], ['search', C(2)]] });
  await page.goto('https://www.youtube.com/');
  await waitFor(() => fake.requests.length === 2 && fake.active === 0, { message: 'probes' });

  const swap = (from, to) => page.evaluate(([f, t2]) => {
    for (const a of document.querySelectorAll(`a[href*="${f}"]`)) a.setAttribute('href', a.getAttribute('href').replace(f, t2));
  }, [from, to]);

  await swap(C(1), P(9));
  await waitFor(async () => (await hiddenIds(page)).includes(P(9)), { message: 'recycled paid hidden' });
  await swap(P(9), C(1));
  await waitFor(async () => (await hiddenIds(page)).length === 0, { message: 'recycled back shown' });
  assert.deepEqual(fake.ids().sort(), [C(1), C(2), P(9)].sort(), 'C1 answered from cache the second time');
});

test('videos YouTube adds or recycles inside its own animation frame are never painted', async (t) => {
  // YouTube renders from requestAnimationFrame callbacks; a check deferred to
  // the next frame would let these be painted once.
  const { fake, page } = await setup(t, { items: [['search', C(1)], ['search', C(2)], ['search', C(3)]] });
  await page.goto('https://www.youtube.com/');
  await waitFor(() => fake.requests.length === 3 && fake.active === 0, { message: 'probes' });
  await page.evaluate(([html, ids]) => new Promise((done) => {
    let n = 0;
    const step = () => {
      if (n < ids.length) { // recycle one item per frame
        const a = document.querySelectorAll('ytd-video-renderer a')[n % 3 * 2];
        a.setAttribute('href', '/watch?v=' + ids[n]);
        a.parentElement.closest('ytd-video-renderer').querySelector('#video-title').setAttribute('href', '/watch?v=' + ids[n]);
      } else if (n === ids.length) { // and append new ones
        document.querySelector('#contents').insertAdjacentHTML('beforeend', html);
      } else return done();
      n++;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), [[T.search(P(20)), T.rich(L(21)), T.lockup(P(22))].join(''), [P(10), P(11), L(12)]]);
  await waitFor(async () => (await hiddenIds(page)).length === 6 && fake.active === 0, { message: 'all hidden' });
  assert.deepEqual(await flashes(page), [], 'no paid video was ever painted');
});

test('handles videos appended later (infinite scroll)', async (t) => {
  const { fake, page } = await setup(t, { items: [['rich', C(1)]] });
  await page.goto('https://www.youtube.com/');
  await waitFor(() => fake.requests.length === 1, { message: 'first' });
  await page.evaluate((h) => {
    const box = document.createElement('div');
    box.innerHTML = h;
    document.querySelector('#contents').prepend(box);
  }, [T.rich(P(2)), T.rich(C(3)), T.lockup(P(4))].join(''));
  await waitFor(async () => (await hiddenIds(page)).length === 2, { message: 'appended hidden' });
  assert.deepEqual(await hiddenIds(page), [P(2), P(4)].sort());
});

test('on a watch page, waits for the main video before probing', async (t) => {
  const items = [['compact', P(1)], ['lockup', C(2)], ['lockup', P(3)]];
  const { fake, page } = await setup(t, { items, video: true });
  await page.goto(`https://www.youtube.com/watch?v=${C(99)}`);
  await sleep(1200);
  assert.equal(fake.requests.length, 0, 'nothing while the main video is loading');

  await page.evaluate(() => document.querySelector('video.html5-main-video').dispatchEvent(new Event('canplay')));
  await waitFor(async () => (await hiddenIds(page)).length === 2, { message: 'sidebar paid hidden' });
  assert.deepEqual(await hiddenIds(page), [P(1), P(3)].sort());
});

test('watch page: still proceeds if the video never reports ready (2 s cap)', async (t) => {
  const { fake, page } = await setup(t, { items: [['compact', P(1)]], video: true });
  await page.goto(`https://www.youtube.com/watch?v=${C(99)}`);
  await sleep(1300);
  assert.equal(fake.requests.length, 0);
  await waitFor(() => fake.requests.length === 1, { timeout: 2500, message: 'probe after cap' });
});

test('SPA navigation aborts in-flight probes and resumes on the new page', async (t) => {
  const items = Array.from({ length: 4 }, (_, i) => ['search', C(i)]);
  const { fake, page } = await setup(t, { items }, { configure: (f) => { f.delay = 1500; } });
  const failed = [];
  page.on('requestfailed', (r) => r.url().includes('/youtubei/') && failed.push(r.failure()?.errorText));
  await page.goto('https://www.youtube.com/');
  await waitFor(() => fake.active === 4, { message: 'all four in flight' });

  await page.evaluate(() => document.dispatchEvent(new CustomEvent('yt-navigate-start', { bubbles: true })));
  await waitFor(() => failed.length === 4, { message: 'aborted' });

  fake.delay = 30;
  await page.evaluate((h) => {
    document.querySelector('#contents').innerHTML = h;
    document.dispatchEvent(new CustomEvent('yt-navigate-finish', { bubbles: true }));
  }, [T.search(P(10)), T.search(C(11))].join(''));
  await waitFor(async () => (await hiddenIds(page)).includes(P(10)), { message: 'new page judged' });
});

test('falls back once if YouTube rejects the field mask', async (t) => {
  const items = Array.from({ length: 6 }, (_, i) => ['search', i % 2 ? P(i) : C(i)]);
  const { fake, page } = await setup(t, { items }, { configure: (f) => { f.rejectMask = true; } });
  await page.goto('https://www.youtube.com/');
  await waitFor(async () => (await hiddenIds(page)).length === 3, { message: 'hidden without mask' });
  const masked = fake.requests.filter((r) => r.headers['x-goog-fieldmask']).length;
  assert.ok(masked <= 6, `mask tried only by the first in-flight probes (${masked})`);
  assert.ok(fake.requests.length <= 6 + 6);
});

test('falls back if the field mask strips everything', async (t) => {
  const items = Array.from({ length: 6 }, (_, i) => ['search', i % 2 ? P(i) : C(i)]);
  const { fake, page } = await setup(t, { items }, { configure: (f) => { f.emptyMask = true; } });
  await page.goto('https://www.youtube.com/');
  await waitFor(async () => (await hiddenIds(page)).length === 3, { message: 'hidden without mask' });
  assert.ok(fake.requests.filter((r) => r.headers['x-goog-fieldmask']).length <= 6);
});

test('backs off on server errors instead of hammering', async (t) => {
  const items = Array.from({ length: 20 }, (_, i) => ['compact', C(i)]);
  const { fake, page } = await setup(t, { items }, {
    viewport: { width: 1280, height: 3000 },
    configure: (f) => { f.status = 503; },
  });
  await page.goto('https://www.youtube.com/');
  await sleep(3000);
  assert.ok(fake.requests.length <= 7, `${fake.requests.length} requests for 20 visible videos`);
  assert.deepEqual(await hiddenIds(page), []);
  assert.equal(await waiting(page), 0, 'fails open: nothing is left blank');
});

test('backs off when YouTube refuses anonymous checks (bot check)', async (t) => {
  const items = Array.from({ length: 20 }, (_, i) => ['compact', U(i)]);
  const { fake, page } = await setup(t, { items }, { viewport: { width: 1280, height: 3000 } });
  await page.goto('https://www.youtube.com/');
  await sleep(3000);
  assert.ok(fake.requests.length <= 11, `${fake.requests.length} requests for 20 visible videos`);
  assert.deepEqual(await hiddenIds(page), []);
  assert.equal(await waiting(page), 0, 'fails open: nothing is left blank');
});

test('an unjudged video keeps its slot but stays invisible until it is known to be clean', async (t) => {
  const { fake, page } = await setup(t, { items: [['search', C(1)], ['search', P(2)], ['search', C(3)]] },
    { configure: (f) => { f.delay = 800; } });
  await page.goto('https://www.youtube.com/');
  await waitFor(() => fake.active > 0, { message: 'checks in flight' });
  const during = await page.evaluate(() => [...document.querySelectorAll('ytd-video-renderer')].map((el) => ({
    id: el.getAttribute('data-spb-vid'), vis: getComputedStyle(el).visibility, h: el.getBoundingClientRect().height,
  })));
  for (const d of during) {
    assert.equal(d.vis, 'hidden', `${d.id} invisible while unjudged`);
    assert.ok(d.h > 0, `${d.id} keeps its slot (no jump when it appears)`);
  }
  await waitFor(async () => (await waiting(page)) === 0, { message: 'all judged' });
  assert.deepEqual(await hiddenIds(page), [P(2)]);
  const after = await page.evaluate(() => [...document.querySelectorAll('ytd-video-renderer:not([data-spb-paid])')].map((el) => getComputedStyle(el).visibility));
  assert.deepEqual(after, ['visible', 'visible']);
  assert.deepEqual(await flashes(page), []);
});

test('home grid: rows before a Shorts shelf stay full when a video is hidden', async (t) => {
  const kids = [['rich', C(1)], ['rich', P(2)], ['rich', C(3)], ['shelf'], ['rich', C(4)], ['rich', C(5)], ['rich', P(6)],
    ['rich', C(7)], ['shelf'], ['rich', C(8)], ['rich', C(9)], ['rich', C(10)]];
  const { page } = await setup(t, { app: homeGrid(kids) }, { viewport: { width: 1200, height: 3000 } });
  await page.goto('https://www.youtube.com/');
  await waitFor(async () => (await hiddenIds(page)).length === 2, { message: 'hidden' });

  // Visible videos grouped by the row they are painted in, plus shelf positions.
  const layout = () => page.evaluate(() => {
    const rows = new Map();
    const shelves = [...document.querySelectorAll('ytd-rich-section-renderer')].map((s) => s.getBoundingClientRect().top);
    for (const el of document.querySelectorAll('ytd-rich-item-renderer')) {
      if (getComputedStyle(el).display === 'none') continue;
      const top = Math.round(el.getBoundingClientRect().top);
      const id = el.querySelector('a[href^="/watch"]').getAttribute('href').match(/v=([\w-]{11})/)[1];
      rows.set(top, [...(rows.get(top) || []), id]);
    }
    return { rows: [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, ids]) => ids), shelves };
  });
  const { rows } = await layout();
  // Before: [C1 P2 C3] shelf [C4 C5 P6] [C7] shelf [C8 C9 C10]
  // After hiding P2 and P6, rows before each shelf are refilled from after it.
  assert.deepEqual(rows, [[C(1), C(3), C(4)], [C(5), C(7), C(8)], [C(9), C(10)]]);

  // Toggle off: original order, nothing reordered.
  await page.evaluate(() => document.documentElement.removeAttribute('data-spb-on'));
  const popup = await page.context().newPage();
  await popup.goto(`chrome-extension://${extensionId()}/popup/popup.html`);
  await popup.click('#toggle');
  await waitFor(() => page.evaluate(() => ![...document.querySelectorAll('#contents > *')].some((e) => e.style.order)), { message: 'orders cleared' });
  assert.deepEqual((await layout()).rows, [[C(1), P(2), C(3)], [C(4), C(5), P(6)], [C(7)], [C(8), C(9), C(10)]]);
});

test('DOM work stays cheap on a huge feed', async (t) => {
  const { fake, page } = await setup(t, { items: [] }, { configure: (f) => { f.delay = 5; } });
  await page.goto('https://www.youtube.com/');
  await sleep(300);
  const measure = () => page.evaluate((tpl) => new Promise((resolve) => {
    const n = 2000;
    let h = '';
    for (let i = 0; i < n; i++) h += tpl.replaceAll('IDIDIDIDIDI', 'C' + String(i).padStart(10, '0'));
    const box = document.querySelector('#contents');
    box.innerHTML = '';
    const t0 = performance.now();
    box.insertAdjacentHTML('beforeend', h);
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - t0)));
  }), T.rich('IDIDIDIDIDI'));

  const on = await measure();
  const ctxPopup = await page.context().newPage();
  await ctxPopup.goto(`chrome-extension://${extensionId()}/popup/popup.html`);
  await ctxPopup.click('#toggle');
  await sleep(200);
  const off = await measure();
  console.log(`  2000 feed items: ${on.toFixed(0)} ms with extension on, ${off.toFixed(0)} ms off`);
  assert.ok(on - off < 250, `extension overhead ${Math.round(on - off)} ms for 2000 items`);
  assert.ok(fake.requests.length <= 12, 'still only the visible ones were probed');
});
