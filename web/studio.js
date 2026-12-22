import { studioWords, presets } from './studio-text.js';
import { decodeAudio, requestJSON, setupTheme } from './common.js';
import { wordAtTime } from './reading.js';

const $ = id => document.getElementById(id);
const script = $('script'), example = script.defaultValue;
const startedTyping = script.value !== example;
const players = ['original','processed'];
const fields = [
  ['pitch','Pitch lift',-4,4,.1],
  ['gain','Volume',-6,6,.5],
  ['stretch','Word length',1,1.4,.01],
  ['echo','Echo',0,.6,.05],
];
const titles = {italic:['Italics','Emphasis'],caps:['ALL CAPS','Intensity'],link:['Links','Echo']};
let settings = structuredClone(presets.gentle);
let rendered, pending, frame, activeAudio, highlighted;
let words = [], buttons = [], urls = [];

setupTheme();
$('studio-help').onclick = () => $('help').showModal();
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => $('help').close();
function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}
function persist() {
  try {
    localStorage.setItem('voicesite-studio', JSON.stringify({text:script.value, settings, voice:$('voice').value}));
  } catch { status('Storage is unavailable. This script will last for this visit only.'); }
}
function clearHighlight() {
  highlighted?.classList.remove('speaking');
  highlighted = null;
}
function stop() {
  for (const kind of players) $(kind + '-audio').pause();
  cancelAnimationFrame(frame);
  clearHighlight();
}
function clearRender() {
  if (!rendered && !urls.length) return;
  stop();
  rendered = activeAudio = null;
  $('comparison').hidden = true;
  for (const kind of players) {
    const audio = $(kind + '-audio');
    audio.removeAttribute('src');
    audio.load();
    $(kind + '-download').removeAttribute('href');
  }
  for (const url of urls) URL.revokeObjectURL(url);
  urls = [];
  for (const button of buttons) button.disabled = true;
  $('seek-hint').textContent = 'After rendering, choose a word to listen from that point.';
}
function setBusy(busy) {
  $('render').disabled = busy;
  $('render').setAttribute('aria-busy',String(busy));
  $('render').querySelector('span').textContent = busy ? 'Rendering…' : 'Render comparison';
}
function invalidate() {
  pending?.abort();
  pending = null;
  setBusy(false);
  clearRender();
  if (script.getAttribute('aria-invalid') === 'true') return;
  status('Changes ready. Render to hear this version.');
  persist();
}
function seek(index) {
  if (!rendered) return;
  const kind = activeAudio === $('original-audio') ? 'original' : 'processed';
  const word = rendered[kind].words.find(w => w.index === index);
  if (!word) return status('No timing is available for this word. Try a nearby word.');
  const audio = $(kind + '-audio');
  audio.currentTime = word.start;
  audio.play().catch(error => {
    if (error.name !== 'AbortError') status('The audio couldn’t play. Try the playback controls below.',true);
  });
}
function preview() {
  buttons = [];
  if (script.value.length > 12_000) {
    words = [];
    $('count').textContent = 'Over 600';
    $('count').classList.add('error');
    script.setAttribute('aria-invalid','true');
    $('reading').textContent = 'Shorten your script to preview it.';
    status('Draft not saved. Paste a shorter passage of up to 600 spoken characters.',true);
    return;
  }
  words = studioWords(script.value);
  const count = words.map(word => word.text).join(' ').length;
  $('count').textContent = count + ' / 600';
  $('count').classList.toggle('error', count > 600);
  script.setAttribute('aria-invalid', String(count > 600));
  if (count > 600) {
    $('reading').textContent = 'Shorten your script to preview it.';
    const excess = count - 600;
    status('Draft not saved. Remove ' + excess + ' spoken character' + (excess === 1 ? '' : 's') + ' to render this script.', true);
    return;
  }
  const fragment = document.createDocumentFragment();
  buttons = words.map((word, i) => {
    const button = document.createElement('button');
    button.textContent = word.text;
    button.className = Object.keys(titles).filter(key => word[key]).join(' ');
    button.disabled = true;
    button.tabIndex = i === 0 ? 0 : -1;
    button.onclick = () => seek(i);
    button.onkeydown = event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const next = {ArrowLeft:i - 1, ArrowRight:i + 1, Home:0, End:buttons.length - 1}[event.key];
      if (!buttons[next]) return;
      button.tabIndex = -1;
      buttons[next].tabIndex = 0;
      buttons[next].focus();
    };
    fragment.append(button, ' ');
    return button;
  });
  $('reading').replaceChildren(fragment);
  if (!words.length) $('reading').textContent = 'Your marked text will appear here.';
}
function display(key, value) {
  if (key === 'stretch' || key === 'echo') return Math.round(value * 100) + '%';
  return (value > 0 ? '+' : '') + value.toFixed(1) + (key === 'pitch' ? ' st' : ' dB');
}
function selectPreset() {
  for (const button of document.querySelectorAll('[data-preset]')) {
    const preset = presets[button.dataset.preset];
    const same = Object.keys(titles).every(kind => Object.keys(preset[kind]).every(key => preset[kind][key] === settings[kind][key]));
    button.setAttribute('aria-pressed',String(same));
  }
}
function controls() {
  $('effects').replaceChildren();
  for (const [kind,[title, description]] of Object.entries(titles)) {
    const section = document.createElement('section');
    section.className = 'effect';
    section.dataset.kind = kind;
    section.innerHTML = `<div class="effect-title"><div><strong>${title}</strong><small>${description}</small></div>
      <label><input type="checkbox" aria-label="Enable ${title}"><span></span></label></div><div class="sliders"></div>`;
    const enabled = section.querySelector('input');
    enabled.checked = settings[kind].enabled;
    function toggle() {
      section.querySelector('label span').textContent = enabled.checked ? 'On' : 'Off';
      section.querySelectorAll('[type=range]').forEach(input => { input.disabled = !enabled.checked; });
    }
    enabled.onchange = () => {
      settings[kind].enabled = enabled.checked;
      toggle();
      selectPreset();
      invalidate();
    };
    for (const [key, name, min, max, step] of fields) {
      const label = document.createElement('label');
      label.innerHTML = `<span class="slider-label"><span>${name}</span><output></output></span>
        <input type="range" min="${min}" max="${max}" step="${step}" aria-label="${title} ${name}">`;
      const input = label.querySelector('input'), output = label.querySelector('output');
      input.value = settings[kind][key];
      const update = () => {
        output.textContent = display(key, Number(input.value));
        input.setAttribute('aria-valuetext',output.textContent);
      };
      update();
      input.oninput = () => {
        settings[kind][key] = Number(input.value);
        update();
        selectPreset();
        invalidate();
      };
      section.querySelector('.sliders').append(label);
    }
    toggle();
    $('effects').append(section);
  }
  selectPreset();
}
function preset(name) {
  settings = structuredClone(presets[name]);
  controls();
  invalidate();
}
try {
  const saved = JSON.parse(localStorage.getItem('voicesite-studio'));
  if (!startedTyping && typeof saved?.text === 'string' && saved.text.length <= 12_000) script.value = saved.text;
  if (saved?.settings && Object.keys(presets.gentle).every(kind => typeof saved.settings[kind]?.enabled === 'boolean'
    && fields.every(([key,,min,max]) => Number.isFinite(saved.settings[kind][key])
      && saved.settings[kind][key] >= min && saved.settings[kind][key] <= max))) settings = saved.settings;
  if ([...$('voice').options].some(o => o.value === saved?.voice)) $('voice').value = saved.voice;
} catch { status('Your settings will apply to this visit.'); }
controls();
preview();
function scriptChanged() {
  preview();
  invalidate();
}
script.oninput = scriptChanged;
$('voice').onchange = invalidate;
document.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => preset(b.dataset.preset));
$('reset').onclick = () => preset('gentle');
$('example').onclick = () => { script.value = example; scriptChanged(); };
document.querySelectorAll('[data-mark]').forEach(button => button.onclick = () => {
  const start = script.selectionStart, end = script.selectionEnd;
  if (start === end) {
    status('Select words in your script, then choose a mark.');
    script.focus();
    return;
  }
  const text = script.value.slice(start,end), mark = button.dataset.mark;
  const replacement = mark === 'caps' ? text.toUpperCase() : mark === 'italic' ? `*${text}*` : `[${text}]`;
  script.setRangeText(replacement,start,end,'select');
  script.focus();
  scriptChanged();
});

function tick() {
  if (!rendered || !activeAudio) return;
  const kind = activeAudio.id.startsWith('original') ? 'original' : 'processed';
  const word = wordAtTime(rendered[kind].words, activeAudio.currentTime);
  const next = buttons[word?.index];
  if (next !== highlighted) {
    clearHighlight();
    highlighted = next;
    highlighted?.classList.add('speaking');
  }
  if (!activeAudio.paused) frame = requestAnimationFrame(tick);
}
for (const kind of players) {
  const audio = $(kind + '-audio');
  audio.onplay = () => {
    if (activeAudio && activeAudio !== audio) activeAudio.pause();
    activeAudio = audio;
    cancelAnimationFrame(frame);
    tick();
  };
  audio.onseeked = () => {
    if (activeAudio && activeAudio !== audio && !activeAudio.paused) return;
    activeAudio = audio;
    cancelAnimationFrame(frame);
    tick();
  };
  audio.onended = () => {
    if (activeAudio !== audio) return;
    cancelAnimationFrame(frame);
    clearHighlight();
  };
}
$('speed').onchange = () => players.forEach(kind => {
  const audio = $(kind + '-audio');
  audio.defaultPlaybackRate = audio.playbackRate = Number($('speed').value);
});

$('render').onclick = async () => {
  if (!words.length || words.map(w => w.text).join(' ').length > 600) {
    status('Enter between 1 and 600 spoken characters.',true);
    script.focus();
    return;
  }
  const controller = new AbortController();
  pending = controller;
  setBusy(true);
  stop();
  status('Generating both versions. The first recording can take a little longer.');
  try {
    const result = await requestJSON('/api/effect-studio/render',{
      body:{words, settings, voice:$('voice').value}, signal:controller.signal, timeout:180_000,
    });
    if (controller.signal.aborted) return;
    clearRender();
    rendered = result;
    for (const kind of players) {
      const bytes = decodeAudio(result[kind].audio);
      const url = URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}));
      urls.push(url);
      const audio = $(kind + '-audio');
      audio.defaultPlaybackRate = Number($('speed').value);
      audio.src = url;
      $(kind + '-download').href = url;
      $(kind + '-duration').textContent = result[kind].duration.toFixed(1) + ' sec';
    }
    for (const button of buttons) button.disabled = false;
    $('seek-hint').textContent = 'Choose a word to seek. Use the arrow keys to move between words.';
    $('comparison').hidden = false;
    status('Both recordings are ready. Compare them in the reading preview.');
    if ($('render') === document.activeElement || document.activeElement === document.body) {
      $('comparison').scrollIntoView({block:'nearest', behavior:'instant'});
    }
  } catch (error) {
    if (!controller.signal.aborted) status(error.message,true);
  } finally {
    if (pending === controller) { pending = null; setBusy(false); }
  }
};
$('save-settings').onclick = () => {
  const settingsFile = {version:1,voice:$('voice').value,text:script.value,settings};
  const url = URL.createObjectURL(new Blob([JSON.stringify(settingsFile,null,2)],{type:'application/json'}));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'voicesite-effects.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
};
window.addEventListener('pagehide', () => { stop(); pending?.abort(); });
setBusy(false);
if (startedTyping) invalidate();
$('startup-error')?.remove();
