import { icon, notify } from './common.js';

const key = 'voicesite.recentlyArchived.v1';
const limit = 100;
const $ = id => document.getElementById(id);

const dateOptions = {month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'};
const dateFormat = new Intl.DateTimeFormat(undefined,dateOptions);
const versionFormat = new Intl.DateTimeFormat(undefined,{...dateOptions,second:'2-digit'});

export function savedDate(value,seconds = false) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? 'Date unavailable' : (seconds ? versionFormat : dateFormat).format(date);
}

export function snapshotPath(url, id) {
  return '/' + url + (id ? '#snapshot=' + encodeURIComponent(id) : '');
}

function isSummary(row) {
  if (!row || typeof row.id !== 'string' || !row.id || typeof row.title !== 'string') return false;
  try {
    return [row.url, row.finalUrl].every(input => {
      if (typeof input !== 'string' || !/^https?:\/\//i.test(input)) return false;
      const url = new URL(input);
      return url.hostname && !url.username && !url.password;
    });
  } catch { return false; }
}

function validProgress(value) {
  return value && ['reader','original'].includes(value.view) && Number.isInteger(value.length) &&
    Number.isInteger(value.index) && value.index > 0 && value.index < value.length && value.length <= 100_000;
}

function action(name, label, run) {
  const button = document.createElement('button');
  button.className = 'icon-button ' + name;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(name));
  button.onclick = run;
  return button;
}

export function setupLibrary() {
  let fallback = [], unavailable = false, adminRows = [];
  function localRows() {
    if (unavailable) return fallback;
    let stored;
    try { stored = localStorage.getItem(key); }
    catch { return fallback; }
    try {
      const rows = JSON.parse(stored || '[]');
      return Array.isArray(rows) ? rows.filter(isSummary).slice(0, limit) : [];
    } catch { return []; }
  }
  function store(rows) {
    if (rows.length > limit) {
      const oldest = rows.findLastIndex((row,i) => i > 0 && !row.pinned);
      rows.splice(oldest > 0 ? oldest : limit,1);
    }
    fallback = rows.slice(0, limit);
    try { localStorage.setItem(key, JSON.stringify(fallback)); }
    catch {
      if (!unavailable) notify('Browser storage is unavailable. This list will last for this visit only.');
      unavailable = true;
      $('library-note').textContent = 'This list lasts for this visit only because browser storage is unavailable.';
    }
  }
  function remember({id, url, finalUrl, title, wordCount, capturedAt}) {
    const rows = localRows();
    const existing = rows.find(row => row.id === id);
    const summary = {id, url, finalUrl, title, wordCount, capturedAt, pinned:!!existing?.pinned,
      progress:existing?.progress, archivedAt:new Date().toISOString()};
    if (isSummary(summary)) store([summary, ...rows.filter(row => row.id !== id)]);
  }

  function progress(id) {
    const saved = localRows().find(row => row.id === id)?.progress;
    return validProgress(saved) ? saved : null;
  }
  function saveProgress(id, value) {
    const rows = localRows();
    const row = rows.find(row => row.id === id);
    // Opening a shared link does not add it to this browser's history.
    if (!row) return;
    if (validProgress(value)) row.progress = value;
    else if (row.progress) delete row.progress;
    else return;
    store(rows);
  }

  function render(admin = false) {
    const rows = admin ? adminRows.filter(isSummary) : localRows();
    const list = $(admin ? 'admin-list' : 'archive-list');
    const search = $(admin ? 'admin-search' : 'search');
    if (!rows.length) search.value = '';
    const query = search.value.trim().toLocaleLowerCase();
    const filtered = rows.filter(row => (row.title + ' ' + row.url).toLocaleLowerCase().includes(query));
    $(admin ? 'admin-count' : 'archive-count').textContent = rows.length;
    if (!admin) {
      $('archive-tools').hidden = !rows.length;
      $('library-note').hidden = !rows.length;
      // Keep returning readers close to their saved pages.
      const anchor = rows.length ? document.querySelector('.samples') : document.querySelector('#home footer');
      if ($('archive').nextElementSibling !== anchor) anchor.before($('archive'));
      const sort = $('sort').value;
      if (sort === 'oldest') filtered.reverse();
      if (sort === 'title') filtered.sort((a,b) => a.title.localeCompare(b.title));
      if (sort === 'short') filtered.sort((a,b) => a.wordCount - b.wordCount);
      filtered.sort((a,b) => Number(!!b.pinned) - Number(!!a.pinned));
    }
    list.replaceChildren();
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.append(icon(query ? 'search' : 'bookmark'));
      const copy = document.createElement('div');
      const heading = document.createElement('h3');
      heading.textContent = query ? 'No matching pages' : admin ? 'No saved pages yet' : 'Your archive is empty';
      const detail = document.createElement('p');
      detail.textContent = query ? 'Try another title or website.' : admin ? 'The latest captures will appear here.' : 'Save a link to see it here the next time you use this browser.';
      copy.append(heading, detail);
      empty.append(copy);
      if (query || !admin) {
        const button = document.createElement('button');
        button.className = 'button secondary';
        button.textContent = query ? 'Clear search' : 'Save a page';
        button.onclick = () => {
          if (query) { search.value = ''; render(admin); search.focus(); }
          else { $('url-input').focus(); $('url-input').scrollIntoView({block:'center'}); }
        };
        empty.append(button);
      }
      list.append(empty);
      return;
    }

    for (const [i, snapshot] of filtered.entries()) {
      const domain = new URL(snapshot.finalUrl).hostname.replace(/^www\./,'');
      const item = document.createElement('div');
      item.className = 'archive-item';
      const row = document.createElement('a');
      row.href = snapshotPath(snapshot.url, snapshot.id);
      row.className = 'archive-row';
      row.innerHTML = '<span class="site-letter" aria-hidden="true"></span><div class="row-copy"><h3></h3><p class="row-meta"><span></span><span></span></p></div><span class="row-date"></span>';
      row.querySelector('.site-letter').textContent = domain.charAt(0).toUpperCase();
      row.querySelector('h3').textContent = snapshot.title || domain;
      row.querySelector('.row-meta span').textContent = domain;
      const detail = row.querySelector('.row-meta span:last-child');
      if (!admin && validProgress(snapshot.progress)) {
        const {index,length} = snapshot.progress;
        detail.className = 'resume-note';
        detail.textContent = '· Resume at ' + Math.max(1, Math.floor(100*index/length)) + '%';
      } else detail.textContent = '· ' + Math.max(1, Math.ceil(Number(snapshot.wordCount || 0) / 220)) + ' min read';
      row.querySelector('.row-date').textContent = savedDate(admin ? snapshot.capturedAt : snapshot.archivedAt || snapshot.capturedAt);
      item.append(row);
      if (!admin) {
        const actions = document.createElement('div');
        actions.className = 'row-actions';
        const pin = action('pin', (snapshot.pinned ? 'Unpin ' : 'Pin ') + snapshot.title, () => {
          store(localRows().map(s => s.id === snapshot.id ? {...s, pinned:!s.pinned} : s));
          render();
          const link = [...list.querySelectorAll('a')].find(a => a.href === row.href);
          link?.parentElement.querySelector('.pin').focus();
        });
        pin.setAttribute('aria-pressed', String(!!snapshot.pinned));
        const remove = action('trash', 'Remove ' + snapshot.title + ' from this browser', () => {
          const existing = localRows();
          const index = existing.findIndex(s => s.id === snapshot.id);
          store(existing.filter(s => s.id !== snapshot.id));
          render();
          const remaining = list.querySelectorAll('.remove');
          (remaining[Math.min(i, remaining.length - 1)] || list.querySelector('button'))?.focus({preventScroll:true});
          notify('Removed from this browser. The public copy remains.', {label:'Undo', run() {
            const latest = localRows();
            if (!latest.some(s => s.id === snapshot.id)) {
              latest.splice(Math.max(0,index), 0, snapshot);
              store(latest);
              render();
            }
          }});
        });
        remove.classList.add('remove');
        actions.append(pin,remove);
        item.append(actions);
      }
      list.append(item);
    }
  }
  $('search').oninput = $('sort').onchange = () => render();
  $('admin-search').oninput = () => render(true);
  window.addEventListener('storage', e => {
    if ((!e.key || e.key === key) && !$('home').hidden) render();
  });
  return {
    remember, render, progress, saveProgress,
    contains(id) { return localRows().some(row => row.id === id); },
    showAdmin(rows) { adminRows = rows; render(true); },
    lockAdmin() { adminRows = []; $('admin-list').replaceChildren(); $('admin-search').value = ''; },
  };
}
