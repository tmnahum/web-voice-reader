// Bundled with the shared reading surface. Executes only in Chrome's isolated world.
if (globalThis.__voicesitePlayer) { globalThis.__voicesitePlayer(); return; }
const host = document.createElement('div');
host.style.cssText = 'all:initial!important;position:fixed!important;bottom:20px!important;right:20px!important;z-index:2147483647!important;';
const shadow = host.attachShadow({mode:'closed'});
shadow.innerHTML = `<style>
:host{color-scheme:light}*{box-sizing:border-box}section{width:min(400px,calc(100vw - 40px));font:14px/1.5 system-ui;color:#203427;background:#fbfcf7;border:1px solid #ced5c4;border-radius:18px;padding:16px;box-shadow:0 8px 40px #0003}header,.controls{display:flex;align-items:center;gap:8px}header{justify-content:space-between;margin-bottom:12px}strong{font-size:16px}details{margin:8px 0}summary,label{cursor:pointer}details label{display:flex;align-items:center;gap:6px;padding:6px 0}input{accent-color:#29452d}button,select{font:inherit;color:inherit;border:1px solid #c9d3be;border-radius:8px;background:white;padding:7px;cursor:pointer}button:focus-visible,select:focus-visible,a:focus-visible{outline:2px solid #547835;outline-offset:2px}#play{background:#29452d;color:white;min-width:65px}#status{margin:10px 0;font-size:12px;color:#52634d}footer{display:flex;gap:8px;align-items:center;flex-wrap:wrap}a{color:#29452d}button:disabled{opacity:.6;cursor:wait}#follow[hidden],#saved[hidden]{display:none}
</style><section aria-label="Voicesite player"><header><strong>Voicesite <small>· this page</small></strong><button id="close" aria-label="Close player">✕</button></header><div class="controls"><button id="play">Play</button><select id="voice" aria-label="Voice"><option value="af_bella">Bella</option><option value="am_michael">Michael</option><option value="af_nicole">Nicole</option><option value="am_eric">Eric</option></select><select id="speed" aria-label="Playback speed">${[.5,.75,1,1.25,1.5,1.75,2,2.5,3].map(n=>`<option value="${n}" ${n===1?'selected':''}>${n}×</option>`).join('')}</select></div><details><summary>Reading settings</summary>
<label><input id="read-footnotes" type="checkbox" role="switch"> Read footnotes</label></details>
<p id="status" role="status">Play sends page text to Voicesite for speech. Click a word to start there.</p><footer><button id="save" title="Save the public URL to Voicesite; your current page and cookies are not uploaded">Save page</button><a id="saved" hidden target="_blank" rel="noopener noreferrer">Open saved page ↗</a><button id="refresh">Refresh text</button><button id="follow" hidden>Follow reading</button></footer></section>`;
document.documentElement.append(host);
const $ = id => shadow.getElementById(id);
let surface, words = [], chunks = [], index = 0, epoch = 0, running = false, paused = false, closed = false;
let observer, sequence, sourceWords = [], cursor = 0;
const readFootnotes = $('read-footnotes');
let context, source, frame, currentClip, startedAt = 0, offset = 0, rate = 1;
const status = text => { $('status').textContent = text; };
async function request(body) {
  const result = await chrome.runtime.sendMessage(body);
  if (!result?.ok) throw new Error(result?.error || 'Extension disconnected. Reload the page and try again.');
  return result.value;
}
function stop() {
  epoch++; running = paused = false;
  if (source) { source.onended = null; source.stop(); source = null; }
  cancelAnimationFrame(frame); surface?.highlight(-1); $('play').textContent = 'Play';
}
function selectWords() {
  sequence = narrationSequence(sourceWords,readFootnotes.checked);
  words = sequence.words;
  chunks = splitReading(words);
}
function readAt(at) {
  const spoken = sequence.fromSource[at];
  if (spoken === -1) return status('Turn on Read footnotes in Reading settings to hear this note.');
  if (spoken >= 0) start(spoken);
}
function rebuild() {
  stop(); observer?.disconnect(); surface?.destroy();
  const root = document.querySelector('article,main,[role="main"]') || document.body;
  surface = readingSurface(root, value => { sourceWords = value; selectWords(); }, readAt,
    following => { $('follow').hidden = following; }, Infinity, footnoteIndex);
  surface.build(); index = cursor = 0;
  $('play').disabled = false;
  observer = new MutationObserver(() => {
    stop(); sourceWords = []; selectWords(); $('play').disabled = true;
    $('saved').hidden = true;
    status('Page content changed. Refresh text to continue reading.');
    observer.disconnect();
  });
  observer.observe(root, {childList:true, subtree:true, characterData:true});
  status(words.length ? `${words.length.toLocaleString()} words ready. Play sends text to Voicesite for speech.` : 'No readable text found on this page.');
}
function tick(token) {
  if (token !== epoch || !source) return;
  const time = offset + (context.currentTime - startedAt) * rate;
  const word = currentClip.words?.find(w => time >= w.start && time < w.end);
  if (word) cursor = index + word.index;
  surface.highlight(word ? sequence.toSource[cursor] : -1);
  frame = requestAnimationFrame(() => tick(token));
}
async function playChunk(chunkIndex, token, at) {
  if (token !== epoch || closed) return;
  if (chunkIndex >= chunks.length) { stop(); index = cursor = 0; status('Finished reading.'); return; }
  const chunk = chunks[chunkIndex];
  cursor = at ?? chunk.start;
  status('Preparing speech…');
  try {
    const clip = await request({type:'speech', text:chunk.text, voice:$('voice').value});
    if (token !== epoch) return;
    const bytes = Uint8Array.from(atob(clip.audio), c => c.charCodeAt(0));
    const buffer = await context.decodeAudioData(bytes.buffer);
    if (token !== epoch) return;
    currentClip = clip; index = chunk.start;
    offset = clip.words?.find(w => w.index === at - index)?.start || 0;
    source = context.createBufferSource(); source.buffer = buffer; rate = Number($('speed').value); source.playbackRate.value = rate;
    source.connect(context.destination); startedAt = context.currentTime;
    source.onended = () => { source = null; cancelAnimationFrame(frame); playChunk(chunkIndex + 1, token); };
    source.start(0, offset); tick(token); status(paused ? 'Paused.' : 'Reading this page.');
  } catch (error) { if (token === epoch) { stop(); status(error.message); } }
}
async function start(at = index) {
  stop(); if (!words.length) return;
  cursor = at;
  context ||= new AudioContext();
  const token = epoch;
  try { await context.resume(); } catch (error) { status(error.message); return; }
  if (token !== epoch) return;
  running = true; $('play').textContent = 'Pause';
  const chunkIndex = Math.max(0, chunks.findIndex((c,i) => at >= c.start && at < (chunks[i+1]?.start ?? words.length)));
  playChunk(chunkIndex, token, at);
}
$('play').onclick = async () => {
  try {
    if (!running) return start();
    paused = !paused;
    await (paused ? context.suspend() : context.resume());
    $('play').textContent = paused ? 'Resume' : 'Pause'; status(paused ? 'Paused.' : 'Reading this page.');
  } catch (error) { stop(); status(error.message); }
};
$('speed').onchange = () => {
  if (source) { offset += (context.currentTime - startedAt) * rate; startedAt = context.currentTime; rate = Number($('speed').value); source.playbackRate.value = rate; }
};
$('voice').onchange = () => { const active = running; stop(); if (active) start(index); };
readFootnotes.onchange = () => {
  chrome.storage?.local.set({readFootnotes:readFootnotes.checked}).catch(() => {});
  if (!sourceWords.some(word => word.footnote)) return;
  const resume = running && !paused;
  const at = sequence.toSource[cursor] ?? 0;
  stop();
  selectWords();
  index = cursor = sequence.nextSpoken(at);
  if (index >= words.length) { index = cursor = 0; return status('Finished reading.'); }
  if (resume) start(index);
  else status('Press Play to continue reading.');
};
$('refresh').onclick = rebuild;
$('follow').onclick = () => surface.setFollowing(true);
$('save').onclick = async () => {
  $('save').disabled = true; status('Saving public page to Voicesite…');
  try {
    const result = await request({type:'save'});
    if (closed) return;
    $('saved').href = result.url; $('saved').hidden = false; status('Page saved to Voicesite.');
  } catch (error) { if (!closed) status(error.message); }
  finally { $('save').disabled = false; }
};
function close() { closed = true; stop(); observer?.disconnect(); surface?.destroy(); context?.close(); host.remove(); delete globalThis.__voicesitePlayer; window.removeEventListener('pagehide', close); }
$('close').onclick = close;
window.addEventListener('pagehide', close);
globalThis.__voicesitePlayer = close;
rebuild();
chrome.storage?.local.get('readFootnotes').then(saved => {
  if (!closed && !running && saved.readFootnotes === true) {
    readFootnotes.checked = true;
    selectWords();
  }
}).catch(() => {});
