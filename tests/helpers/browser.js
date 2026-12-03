// Launches Chromium with the unpacked extension and a fake www.youtube.com.
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright');
const { playerResponse } = require('./fixtures.js');

// SPB_EXT: test another copy, e.g. the unpacked store zip.
const EXT = path.resolve(process.env.SPB_EXT || path.join(__dirname, '../../extension'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Chrome derives an unpacked extension's id from its absolute path.
function extensionId(dir = EXT) {
  const hex = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

class FakeYouTube {
  constructor() {
    this.pages = {}; //       pathname -> html | (url) => html ; '*' = default
    this.requests = []; //    player requests seen
    this.active = 0;
    this.maxActive = 0;
    this.delay = 60; //       player latency (ms)
    this.status = 0; //       force an HTTP error status for player calls
    this.rejectMask = false; // answer 400 to field-masked calls
    this.emptyMask = false; //  answer {} to field-masked calls (mask accepted, nothing kept)
    this.slowMs = 0; //       latency of /slow.png (delays window load)
  }

  async handle(route) {
    const req = route.request();
    const url = new URL(req.url());
    try {
      if (url.pathname.startsWith('/youtubei/v1/player')) return await this.player(route, req);
      if (url.pathname === '/slow.png') {
        await sleep(this.slowMs);
        return await route.fulfill({ status: 404, body: '' });
      }
      const html = this.pages[url.pathname] ?? this.pages['*'] ?? '<html><body></body></html>';
      return await route.fulfill({ contentType: 'text/html; charset=utf-8', body: typeof html === 'function' ? html(url) : html });
    } catch {
      // request was aborted by the page / context closed
    }
  }

  async player(route, req) {
    const headers = await req.allHeaders();
    const body = JSON.parse(req.postData() || '{}');
    const masked = !!headers['x-goog-fieldmask'];
    this.requests.push({ id: body.videoId, headers, body, t: Date.now(), url: req.url() });
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    await sleep(this.delay);
    this.active--;
    if (this.status) return route.fulfill({ status: this.status, contentType: 'application/json', body: '{}' });
    if (this.rejectMask && masked) {
      return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":{"code":400,"message":"Invalid field selection"}}' });
    }
    if (this.emptyMask && masked) return route.fulfill({ contentType: 'application/json', body: '{}' });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(playerResponse(body.videoId, { masked })) });
  }

  ids() {
    return this.requests.map((r) => r.id);
  }
}

async function launch(fake, { viewport = { width: 1280, height: 800 } } = {}) {
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium', // new headless mode: supports extensions
    headless: !process.env.HEADED,
    viewport,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  await ctx.addCookies([{ name: 'SID', value: 'secret-session', domain: '.youtube.com', path: '/', secure: true }]);
  await ctx.route('https://www.youtube.com/**', (route) => fake.handle(route));
  return ctx;
}

async function waitFor(fn, { timeout = 5000, interval = 50, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${message}`);
    await sleep(interval);
  }
}

// Video ids currently hidden by the extension (marked and actually not rendered).
function hiddenIds(page) {
  return page.evaluate(() => [...document.querySelectorAll('[data-spb-paid]')]
    .filter((el) => getComputedStyle(el).display === 'none')
    .map((el) => el.getAttribute('data-spb-vid'))
    .sort());
}

// Video ids whose item element is rendered (display != none).
function shownLinks(page) {
  return page.evaluate(() => [...document.querySelectorAll('a[href]')]
    .filter((a) => a.closest('ytd-app') && a.offsetParent !== null)
    .map((a) => a.getAttribute('href')));
}

module.exports = { EXT, FakeYouTube, launch, waitFor, sleep, extensionId, hiddenIds, shownLinks };
