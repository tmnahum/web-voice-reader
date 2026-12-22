import { JSDOM, VirtualConsole } from 'jsdom';
import createDOMPurify from 'dompurify';
import { Readability } from '@mozilla/readability';
import { footnoteIndex } from '../web/footnotes.js';
import { prepareImages } from './images.js';

const options = url => ({ url, virtualConsole:new VirtualConsole() });
const markers = ['data-vs-anchor','data-vs-footnote','data-vs-ref','data-vs-back'];

function markNotes(root, url) {
  for (const el of root.querySelectorAll(markers.map(name => '[' + name + ']').join(','))) {
    for (const name of markers) el.removeAttribute(name);
  }
  const {references, bodies, backlinks} = footnoteIndex(root, url);
  const notes = [...bodies];
  const numbers = new Map(notes.map((body,i) => [body, String(i)]));
  for (const [link,body] of references) {
    if (body) link.setAttribute('data-vs-ref', numbers.get(body));
  }
  for (const link of backlinks) link.setAttribute('data-vs-back','');
  for (const body of notes) body.setAttribute('data-vs-footnote','');
  return notes;
}

function prepareLinks(reader, url, base) {
  const destinations = new Set();
  for (const a of reader.querySelectorAll('a[href],area[href]')) {
    const raw = a.getAttribute('href').trim();
    let link;
    try { link = new URL(raw, raw.startsWith('#') ? url : base); }
    catch { a.removeAttribute('href'); continue; }
    if (raw.startsWith('#') || (link.hash && link.href.slice(0,-link.hash.length) === url)) {
      a.setAttribute('href',link.hash || '#');
      a.removeAttribute('target');
      const id = link.hash.slice(1);
      try { destinations.add(decodeURIComponent(id)); } catch { destinations.add(id); }
    } else {
      a.href = link.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    const label = a.textContent.trim();
    if (!a.hasAttribute('aria-label') && /^\[?\d+\]?$/.test(label)) {
      if (a.hasAttribute('data-vs-ref')) a.setAttribute('aria-label','Footnote ' + label);
      if (a.hasAttribute('data-vs-back')) a.setAttribute('aria-label','Back to reference ' + label);
    }
  }
  // Keep only referenced destinations as inert metadata. Source IDs and
  // names must never enter the app document or collide with its controls.
  for (const el of reader.querySelectorAll('[id],a[name]')) {
    const name = destinations.has(el.id) ? el.id : el.getAttribute('name');
    if (name && destinations.has(name)) el.setAttribute('data-vs-anchor', name);
  }
}

// Readability may discard short or link-heavy notes, even when it keeps their
// references. Set them aside on the extraction copy and restore each one once.
export function extractReader(document, url) {
  const base = document.baseURI;
  const copy = document.cloneNode(true);
  const notes = markNotes(copy, url);
  for (const body of notes) body.remove();
  // Otherwise Readability expands bare fragments against a site's <base>.
  if (base !== url) {
    for (const link of copy.querySelectorAll('a[href^="#"]')) link.href = url + link.getAttribute('href');
  }
  let article;
  try { article = new Readability(copy, {maxElemsToParse:60000}).parse(); } catch { /* fall back to the body */ }
  const dom = new JSDOM(article?.content || document.body.innerHTML, options(url));
  try {
    const reader = dom.window.document;
    if (article) {
      const seen = new Set();
      let list;
      for (const ref of reader.querySelectorAll('a[data-vs-ref]')) {
        const body = notes[ref.getAttribute('data-vs-ref')];
        if (!body || seen.has(body)) continue;
        seen.add(body);
        if (body.tagName === 'LI') {
          if (!list) { list = reader.createElement('ol'); reader.body.append(list); }
          list.append(body);
        } else reader.body.append(body);
      }
    } else markNotes(reader, url);
    prepareImages(reader, base);
    prepareLinks(reader, url, base);
    const readerHtml = createDOMPurify(document.defaultView).sanitize(reader.body.innerHTML, {
      // An ID like "fn:one" is a lookup key, never a URL or a selector.
      ADD_ATTR:['target', ...markers], ADD_URI_SAFE_ATTR:['data-vs-anchor'], ALLOW_DATA_ATTR:false,
      FORBID_TAGS:['style','link','form','input','button','textarea','select','iframe','svg','math','audio','video','source','object','embed','picture','template','dialog'],
      FORBID_ATTR:['style','class','id','name','autofocus','contenteditable','tabindex','ping','accesskey','popover'],
    });
    reader.body.innerHTML = readerHtml;
    const text = reader.body.textContent.replace(/\s+/g, ' ').trim();
    return {article, readerHtml, text, wordCount:text.split(/\s+/).filter(Boolean).length};
  } finally { dom.window.close(); }
}

// Upgrade the derived Reader view of a pre-anchor snapshot without fetching
// the live page or modifying its archived source or version history.
export function recoverReader({originalHtml, finalUrl, url}) {
  const dom = new JSDOM(originalHtml, options(finalUrl || url));
  try {
    const {readerHtml, text, wordCount} = extractReader(dom.window.document, finalUrl || url);
    return text ? {readerHtml, text, wordCount, readerVersion:7} : null;
  } finally { dom.window.close(); }
}
