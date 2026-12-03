const select = document.getElementById('server');
chrome.storage.local.get('server').then(({server}) => { if (server) select.value = server; });
document.getElementById('save').onclick = async () => {
  await chrome.storage.local.set({server:select.value});
  document.getElementById('status').textContent = 'Saved. Close and reopen the on-page player to use these settings.';
};
