const toggle = document.getElementById('toggle');
const status = document.getElementById('status');

function render(enabled, hidden) {
  toggle.checked = enabled;
  if (!enabled) status.textContent = 'オフ';
  else if (hidden == null) status.textContent = 'オン';
  else status.textContent = `オン ・ このタブで ${hidden} 件を非表示`;
}

async function hiddenInActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.tabs.sendMessage(tab.id, 'spb:stats');
    return res?.hidden;
  } catch {
    return undefined; // not a YouTube tab
  }
}

(async () => {
  const { enabled = true } = await chrome.storage.local.get('enabled');
  render(enabled);
  if (enabled) render(enabled, await hiddenInActiveTab());
})();

toggle.addEventListener('change', async () => {
  const enabled = toggle.checked;
  await chrome.storage.local.set({ enabled });
  render(enabled);
  if (enabled) setTimeout(async () => render(enabled, await hiddenInActiveTab()), 300);
});
