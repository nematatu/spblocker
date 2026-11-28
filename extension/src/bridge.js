// Runs in the page's MAIN world, once per page load.
// Copies the few InnerTube values the isolated content script needs
// (hl / gl / visitorData) onto <html>, because the isolated world cannot
// read window.ytcfg. No network, no listeners.
(() => {
  try {
    const client = window.ytcfg?.get?.('INNERTUBE_CONTEXT')?.client || {};
    document.documentElement.dataset.spbCfg = JSON.stringify({
      hl: client.hl,
      gl: client.gl,
      visitorData: client.visitorData,
    });
  } catch {
    // Fall back to defaults in core.js.
  }
})();
