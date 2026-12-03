// Fake YouTube pages and player responses for the tests.
//
// Video id prefixes decide what the fake player endpoint says:
//   P… paid (current overlay format)   L… paid (legacy format)
//   U… not playable anonymously        anything else: not paid

const vid = (prefix, n) => prefix + String(n).padStart(10, '0');

const PAID_OVERLAY = [{
  playerOverlayLayerRenderer: {
    featurePlayerOverlayRenderers: [{
      featurePlayerOverlayRenderer: {
        content: {
          elementRenderer: {
            compatibilityOptions: {
              paidContentOverlayElementRendererOptions: { durationMs: '10000' },
            },
          },
        },
      },
    }],
  },
}];

function playerResponse(id, { masked = true } = {}) {
  const json = { playabilityStatus: { status: id.startsWith('U') ? 'LOGIN_REQUIRED' : 'OK' } };
  if (id.startsWith('P')) json.playerOverlayLayerRenderers = PAID_OVERLAY;
  if (id.startsWith('L')) json.paidContentOverlay = { paidContentOverlayRenderer: { durationMs: '10000' } };
  if (!masked) {
    // What an unmasked response roughly looks like: lots of stream data.
    json.videoDetails = { videoId: id, title: 'Video ' + id };
    json.streamingData = { adaptiveFormats: Array.from({ length: 40 }, (_, i) => ({ itag: i, url: 'x'.repeat(1500) })) };
    json.playerOverlayLayerRenderers ??= [{ playerOverlayLayerRenderer: { featurePlayerOverlayRenderers: [] } }];
  }
  return json;
}

// Markup modelled on the desktop YouTube DOM (2025-2026).
const T = {
  rich: (id) => `<ytd-rich-item-renderer><div id="content"><yt-lockup-view-model><div class="yt-lockup-view-model">
      <a class="yt-lockup-view-model__content-image" href="/watch?v=${id}&pp=0gcJCdgAo7VqN5tD"><div class="thumb"></div></a>
      <h3><a href="/watch?v=${id}">Video ${id}</a></h3></div></yt-lockup-view-model></div></ytd-rich-item-renderer>`,
  richOld: (id) => `<ytd-rich-item-renderer><ytd-rich-grid-media><ytd-thumbnail>
      <a id="thumbnail" href="/watch?v=${id}"></a></ytd-thumbnail><a id="video-title-link" href="/watch?v=${id}">Video ${id}</a>
      </ytd-rich-grid-media></ytd-rich-item-renderer>`,
  search: (id) => `<ytd-video-renderer><ytd-thumbnail><a id="thumbnail" href="/watch?v=${id}&pp=ygUEdGVzdA%3D%3D"></a></ytd-thumbnail>
      <a id="video-title" href="/watch?v=${id}&pp=ygUEdGVzdA%3D%3D">Video ${id}</a></ytd-video-renderer>`,
  compact: (id) => `<ytd-compact-video-renderer><a id="thumbnail" href="/watch?v=${id}"></a></ytd-compact-video-renderer>`,
  grid: (id) => `<ytd-grid-video-renderer><a id="thumbnail" href="/watch?v=${id}"></a></ytd-grid-video-renderer>`,
  lockup: (id) => `<yt-lockup-view-model><div><a href="/watch?v=${id}"><div class="thumb"></div></a></div></yt-lockup-view-model>`,
  shorts: (id) => `<ytd-rich-item-renderer><ytm-shorts-lockup-view-model><a href="/shorts/${id}"></a></ytm-shorts-lockup-view-model></ytd-rich-item-renderer>`,
  mix: (id) => `<yt-lockup-view-model><a href="/watch?v=${id}&list=RD${id}&start_radio=1"></a></yt-lockup-view-model>`,
  ad: (id) => `<ytd-rich-item-renderer><ytd-ad-slot-renderer><a href="https://www.googleadservices.com/pagead/aclk?sa=L&watch?v=${id}"></a></ytd-ad-slot-renderer></ytd-rich-item-renderer>`,
};

// Home feed: <ytd-rich-grid-renderer><div id="contents"> is a wrapping flex box
// with N items per row and full-width shelves (ytd-rich-section-renderer).
function homeGrid(children, perRow = 3) {
  return `<style>
    ytd-rich-grid-renderer { display: block; --ytd-rich-grid-items-per-row: ${perRow}; }
    ytd-rich-grid-renderer > #contents { display: flex; flex-wrap: wrap; }
    ytd-rich-grid-renderer > #contents > ytd-rich-item-renderer { box-sizing: border-box; width: calc(100% / ${perRow}); height: 200px; }
    ytd-rich-section-renderer { display: block; width: 100%; height: 150px; background: #eee; }
  </style><ytd-rich-grid-renderer><div id="contents">${children.map(([t, id]) =>
    t === 'shelf' ? '<ytd-rich-section-renderer>Shorts</ytd-rich-section-renderer>' : T[t](id)).join('')}</div></ytd-rich-grid-renderer>`;
}

function page({ items = [], video = false, slowImage = false, extraHead = '', app = null } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8">
<script>window.ytcfg = { d: { INNERTUBE_CONTEXT: { client: { hl: 'ja', gl: 'JP', visitorData: 'VISITOR123' } } }, get(k) { return this.d[k]; } };</script>
<style>
  body { margin: 0; }
  ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, yt-lockup-view-model {
    display: block; height: 220px; border-bottom: 1px solid #ccc;
  }
</style>${extraHead}</head><body>
<ytd-app>${app ?? `<div id="contents">${items.map(([t, id]) => T[t](id)).join('\n')}</div>`}</ytd-app>
${video ? '<video class="html5-main-video"></video>' : ''}
${slowImage ? '<img src="/slow.png">' : ''}
</body></html>`;
}

module.exports = { vid, playerResponse, T, page, homeGrid, PAID_OVERLAY };
