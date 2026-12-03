export const servers = ['https://voicesite.remoth.net', 'http://localhost:28767', 'http://127.0.0.1:28767'];
export async function handleMessage(message, sender) {
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0) throw new Error('Open Voicesite on a web page first.');
  const {server = servers[0]} = await chrome.storage.local.get('server');
  if (!servers.includes(server)) throw new Error('Choose a Voicesite server in extension options.');
  let path, body;
  if (message.type === 'speech') {
    if (typeof message.text !== 'string' || !message.text.trim() || message.text.length > 600 || !['af_bella','am_michael','af_nicole','am_eric'].includes(message.voice)) throw new Error('Invalid speech request.');
    path = '/api/speech'; body = {text:message.text, voice:message.voice};
  } else if (message.type === 'save') {
    // Trust the browser's tab URL, never a page-supplied fetch destination.
    const url = new URL(sender.url || sender.tab.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Only HTTP and HTTPS pages can be saved.');
    url.hash = '';
    path = '/api/capture'; body = {url:url.href};
  } else throw new Error('Unknown Voicesite action.');
  const response = await fetch(server + path, {method:'POST', credentials:'omit', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  let value;
  try { value = await response.json(); } catch { throw new Error('Voicesite returned an unexpected response. Check the server in extension options.'); }
  if (!response.ok) throw new Error(value.error || 'Voicesite request failed.');
  return message.type === 'save' ? {url:`${server}/archive/${encodeURIComponent(value.id)}`} : value;
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handleMessage(message, sender).then(value => respond({ok:true, value}), error => respond({ok:false, error:error.message}));
  return true;
});
chrome.action.onClicked.addListener(async tab => {
  try {
    await chrome.scripting.executeScript({target:{tabId:tab.id}, files:['content.js']});
    await chrome.action.setBadgeText({tabId:tab.id, text:''});
  } catch {
    await chrome.action.setBadgeText({tabId:tab.id, text:'!'});
    await chrome.action.setTitle({tabId:tab.id, title:'Voicesite cannot run here. Open a regular web page (Chrome settings, the Web Store and PDFs are unsupported).'});
  }
});
