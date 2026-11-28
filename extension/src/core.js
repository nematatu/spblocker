// Pure helpers shared by content.js and the unit tests. No DOM, no network.
(() => {
  'use strict';

  // YouTube only discloses "Includes paid promotion" in the per-video *player*
  // response, never in home/search/related feed data. The ANDROID client
  // carries it as a small overlay (the current WEB response does not), so the
  // probe asks as ANDROID.
  const CLIENT = Object.freeze({
    name: 'ANDROID',
    id: '3',
    version: '21.03.36',
    sdk: 36,
    osVersion: '16',
  });

  // Ask the server to send back only the fields we read: 37-450 bytes instead
  // of the full ~170 KB player response (measured on real YouTube, Nov 2026).
  // If YouTube ever rejects the mask, content.js drops it and retries without.
  const FIELD_MASK = 'playabilityStatus.status,paidContentOverlay,' +
    'playerOverlayLayerRenderers.playerOverlayLayerRenderer.featurePlayerOverlayRenderers.featurePlayerOverlayRenderer' +
    '.content.elementRenderer.compatibilityOptions.paidContentOverlayElementRendererOptions';

  const DAY_MS = 864e5;
  const TTL_DAYS_PAID = 90;
  const TTL_DAYS_CLEAN = 14;

  const ID_RE = /^[A-Za-z0-9_-]{11}$/;

  /**
   * Video id of a plain watch link, or null.
   * Playlists/mixes (list=), Shorts, channels and ads return null.
   */
  function videoIdFromHref(href) {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, 'https://www.youtube.com');
    } catch {
      return null;
    }
    if (url.pathname !== '/watch' || url.searchParams.has('list')) return null;
    if (!/(^|\.)youtube\.com$/.test(url.hostname)) return null;
    const id = url.searchParams.get('v');
    return id && ID_RE.test(id) ? id : null;
  }

  function buildPlayerRequest(videoId, cfg = {}, useMask = true) {
    const client = {
      clientName: CLIENT.name,
      clientVersion: CLIENT.version,
      androidSdkVersion: CLIENT.sdk,
      osName: 'Android',
      osVersion: CLIENT.osVersion,
      hl: cfg.hl || 'en',
      gl: cfg.gl || 'US',
    };
    if (cfg.visitorData) client.visitorData = cfg.visitorData;

    const headers = {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': CLIENT.id,
      'X-YouTube-Client-Version': CLIENT.version,
    };
    if (useMask) headers['X-Goog-FieldMask'] = FIELD_MASK;

    return {
      url: '/youtubei/v1/player?prettyPrint=false',
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify({
          context: { client },
          videoId,
          racyCheckOk: true,
          contentCheckOk: true,
        }),
        credentials: 'omit', // anonymous: no cookies, no account, no history
        cache: 'no-store',
        priority: 'low',
      },
    };
  }

  /** True if the player response carries a paid-promotion disclosure. */
  function hasPaidDisclosure(json) {
    if (!json || typeof json !== 'object') return false;
    if (json.paidContentOverlay) return true;
    for (const layer of json.playerOverlayLayerRenderers || []) {
      for (const f of layer?.playerOverlayLayerRenderer?.featurePlayerOverlayRenderers || []) {
        const opts = f?.featurePlayerOverlayRenderer?.content?.elementRenderer?.compatibilityOptions;
        if (opts?.paidContentOverlayElementRendererOptions) return true;
      }
    }
    // Layout drift guard: any "paidContentOverlay*" key anywhere.
    const stack = [json];
    let budget = 20000;
    while (stack.length && budget-- > 0) {
      const node = stack.pop();
      for (const key in node) {
        const v = node[key];
        if (v && typeof v === 'object') {
          if (key.startsWith('paidContentOverlay')) return true;
          stack.push(v);
        }
      }
    }
    return false;
  }

  /**
   * 'paid' | 'clean' | 'unknown'.
   * 'unknown' (not playable for an anonymous client, bot check, private...)
   * is never cached.
   */
  function classify(json) {
    if (!json || json.playabilityStatus?.status !== 'OK') return 'unknown';
    return hasPaidDisclosure(json) ? 'paid' : 'clean';
  }

  // Cache values are one integer per video: day * 2 + paid.
  const today = (now = Date.now()) => Math.floor(now / DAY_MS);
  const encode = (paid, day = today()) => day * 2 + (paid ? 1 : 0);

  /** true / false if fresh, undefined if missing or expired. */
  function decode(value, day = today()) {
    if (typeof value !== 'number') return undefined;
    const paid = (value & 1) === 1;
    const age = day - Math.floor(value / 2);
    return age >= 0 && age <= (paid ? TTL_DAYS_PAID : TTL_DAYS_CLEAN) ? paid : undefined;
  }

  const api = { CLIENT, FIELD_MASK, videoIdFromHref, buildPlayerRequest, hasPaidDisclosure, classify, today, encode, decode };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.SPB_CORE = api;
})();
