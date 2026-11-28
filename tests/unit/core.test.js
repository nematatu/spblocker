const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../../extension/src/core.js');
const { playerResponse } = require('../helpers/fixtures.js');

test('videoIdFromHref: plain watch links', () => {
  assert.equal(C.videoIdFromHref('/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(C.videoIdFromHref('/watch?v=dQw4w9WgXcQ&pp=ygUEdGVzdA%3D%3D'), 'dQw4w9WgXcQ');
  assert.equal(C.videoIdFromHref('/watch?v=dQw4w9WgXcQ&t=42s'), 'dQw4w9WgXcQ');
  assert.equal(C.videoIdFromHref('https://www.youtube.com/watch?v=a-b_c1234Z9'), 'a-b_c1234Z9');
});

test('videoIdFromHref: ignores playlists, mixes, shorts, channels, ads, junk', () => {
  assert.equal(C.videoIdFromHref('/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ&start_radio=1'), null);
  assert.equal(C.videoIdFromHref('/watch?v=dQw4w9WgXcQ&list=PL0123456789'), null);
  assert.equal(C.videoIdFromHref('/shorts/dQw4w9WgXcQ'), null);
  assert.equal(C.videoIdFromHref('/@channel'), null);
  assert.equal(C.videoIdFromHref('https://www.googleadservices.com/pagead/aclk?x=1&watch?v=dQw4w9WgXcQ'), null);
  assert.equal(C.videoIdFromHref('https://evil.example/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(C.videoIdFromHref('/watch?v=short'), null);
  assert.equal(C.videoIdFromHref('/watch?v=dQw4w9WgXcQ"]x'), null);
  assert.equal(C.videoIdFromHref(''), null);
  assert.equal(C.videoIdFromHref(null), null);
});

test('classify: current overlay format (playerOverlayLayerRenderers)', () => {
  assert.equal(C.classify(playerResponse('P0000000001')), 'paid');
  assert.equal(C.classify(playerResponse('P0000000001', { masked: false })), 'paid');
});

test('classify: real masked responses captured from YouTube (2026-11)', () => {
  // vDKyNjO5djM: shows "プロモーションを含みます" on youtube.com
  const paid = {"playabilityStatus":{"status":"OK"},"playerOverlayLayerRenderers":[{"playerOverlayLayerRenderer":{"featurePlayerOverlayRenderers":[{"featurePlayerOverlayRenderer":{"content":{"elementRenderer":{"compatibilityOptions":{"paidContentOverlayElementRendererOptions":{"durationMs":"10000","showInPip":true}}}}}}]}}]};
  // YwpUF8Un35U: has an unrelated player overlay, no disclosure
  const clean = {"playabilityStatus":{"status":"OK"},"playerOverlayLayerRenderers":[{"playerOverlayLayerRenderer":{"featurePlayerOverlayRenderers":[{"featurePlayerOverlayRenderer":{"content":{"elementRenderer":{}}}}]}}]};
  assert.equal(C.classify(paid), 'paid');
  assert.equal(C.classify(clean), 'clean');
  assert.equal(C.classify({"playabilityStatus":{"status":"OK"}}), 'clean');
  assert.equal(C.classify({"playabilityStatus":{"status":"LOGIN_REQUIRED"}}), 'unknown'); // bot check
});

test('classify: legacy paidContentOverlay format', () => {
  assert.equal(C.classify(playerResponse('L0000000001')), 'paid');
});

test('classify: drifted layout is still caught by the key scan', () => {
  const json = {
    playabilityStatus: { status: 'OK' },
    somewhereNew: [{ deeper: { paidContentOverlayViewModel: { text: 'Includes paid promotion' } } }],
  };
  assert.equal(C.classify(json), 'paid');
});

test('classify: clean and unknown', () => {
  assert.equal(C.classify(playerResponse('C0000000001')), 'clean');
  assert.equal(C.classify(playerResponse('C0000000001', { masked: false })), 'clean');
  assert.equal(C.classify(playerResponse('U0000000001')), 'unknown'); // LOGIN_REQUIRED
  assert.equal(C.classify({}), 'unknown');
  assert.equal(C.classify(null), 'unknown');
  // A string value mentioning the key is not a disclosure.
  assert.equal(C.classify({ playabilityStatus: { status: 'OK' }, x: 'paidContentOverlay' }), 'clean');
});

test('buildPlayerRequest: anonymous, low priority, masked ANDROID request', () => {
  const { url, init } = C.buildPlayerRequest('dQw4w9WgXcQ', { hl: 'ja', gl: 'JP', visitorData: 'VIS' });
  assert.equal(url, '/youtubei/v1/player?prettyPrint=false');
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.priority, 'low');
  assert.equal(init.headers['X-Goog-FieldMask'], C.FIELD_MASK);
  const body = JSON.parse(init.body);
  assert.equal(body.videoId, 'dQw4w9WgXcQ');
  assert.equal(body.context.client.clientName, 'ANDROID');
  assert.equal(body.context.client.hl, 'ja');
  assert.equal(body.context.client.gl, 'JP');
  assert.equal(body.context.client.visitorData, 'VIS');

  const plain = C.buildPlayerRequest('dQw4w9WgXcQ', {}, false);
  assert.equal(plain.init.headers['X-Goog-FieldMask'], undefined);
  assert.equal(JSON.parse(plain.init.body).context.client.hl, 'en');
});

test('cache encode/decode with TTL', () => {
  const d = 20000;
  assert.equal(C.decode(C.encode(true, d), d), true);
  assert.equal(C.decode(C.encode(false, d), d), false);
  assert.equal(C.decode(C.encode(true, d), d + 90), true);
  assert.equal(C.decode(C.encode(true, d), d + 91), undefined);
  assert.equal(C.decode(C.encode(false, d), d + 14), false);
  assert.equal(C.decode(C.encode(false, d), d + 15), undefined);
  assert.equal(C.decode(undefined, d), undefined);
  assert.equal(C.decode('x', d), undefined);
  assert.equal(C.decode(C.encode(true, d + 5), d), undefined); // from the future
});
