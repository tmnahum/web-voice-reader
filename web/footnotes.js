// Used on the source DOM before Readability, and on each live reading surface.
// Keep the association local to this article, even for arbitrary author IDs.
export function footnoteIndex(root, pageUrl) {
  const references = new Map(), bodies = new Set(), backlinks = new Set();
  const links = root.querySelectorAll('a[href*="#"]');
  if (!links.length) return {references, bodies, backlinks};

  const targets = new Map();
  for (const el of root.querySelectorAll('[id],a[name],[data-vs-anchor]')) {
    for (const name of [el.id, el.getAttribute('name'), el.getAttribute('data-vs-anchor')]) {
      if (name && !targets.has(name)) targets.set(name, el);
    }
  }
  // A live page may already be at a fragment or use a separate asset base.
  const source = (pageUrl || root.ownerDocument?.URL || root.URL || root.baseURI).split('#')[0];
  const note = '[data-vs-footnote],div.footnote,aside.footnote,li.footnote,[role="doc-footnote"],[role="doc-endnote"],[data-component-name="FootnoteToDOM"]';
  const marked = '.footnote-anchor,.footnote-ref,.footnote-reference,[role="doc-noteref"],[data-footnote-ref],[data-vs-ref]';
  const back = '.footnote-number,.footnote-backref,.footnote-back-reference,.reversefootnote,[role="doc-backlink"],[data-footnote-backref],[data-vs-back]';
  const destinations = new Map();
  for (const link of links) {
    const raw = link.getAttribute('href').trim();
    if (!raw.startsWith('#')) {
      try {
        const url = new URL(raw, root.baseURI);
        url.hash = '';
        if (url.href !== source) continue;
      } catch { continue; }
    }
    let id = raw.slice(raw.indexOf('#') + 1);
    try { id = decodeURIComponent(id); } catch { /* A literal percent is valid in an ID. */ }
    const target = targets.get(id);
    if (link.matches(back) || /^(?:footnote-anchor-|(?:user-content-)?fnref(?:[-_:]|\d)|cite_ref-)/i.test(id)) {
      backlinks.add(link);
      continue;
    }
    if (target) destinations.set(link, target);
    const explicit = link.matches(marked) || /^(?:footnote[-_:]?\d|(?:user-content-)?fn(?:[-_:]|\d)|cite_note-)/i.test(id);
    const container = target?.closest(note);
    if (!explicit && !container && !target?.matches('.footnotes li,[role="doc-endnotes"] li,[data-footnotes] li')) continue;
    // Substack targets the return link just before the note text. Markdown
    // usually targets the list item itself, with a return link at the end.
    const body = container || target?.closest('li') || (target?.matches('a') ? target.parentElement : target);
    if (!body || body === root || body.contains(link) || body.matches('html,body,main,article')) {
      if (explicit) references.set(link, null);
      continue;
    }
    references.set(link, body);
    bodies.add(body);
  }
  for (const [link, target] of destinations) {
    if (references.has(target) || (target.matches('sup') && references.has(target.querySelector('a')))) backlinks.add(link);
  }
  return {references, bodies, backlinks};
}

// DOM indices always include the note. Only the spoken sequence changes,
// so a bookmark or a click can address the same word with either setting.
export function narrationSequence(source, readFootnotes) {
  const words = [], toSource = [], fromSource = [];
  for (const [i,word] of source.entries()) {
    if (word.footnote && !readFootnotes) {
      fromSource.push(-1);
      continue;
    }
    fromSource.push(words.length);
    toSource.push(i);
    words.push(word);
  }
  function nextSpoken(at) {
    while (fromSource[at] === -1) at++;
    return fromSource[at] ?? words.length;
  }
  return {words, toSource, fromSource, nextSpoken};
}
