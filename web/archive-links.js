// Shared by the reader and the sandboxed original-page bridge.
export function archiveLinks(root, sourceUrl, archiveOrigin, navigate, onJump = () => {}, baseUrl = sourceUrl) {
  const originals = new WeakMap();
  const source = new URL(sourceUrl);
  source.hash = '';
  function rewrite(link) {
    const raw = link.getAttribute('href')?.trim();
    if (!raw) return null;
    const previous = originals.get(link);
    if (previous?.href === raw) return previous.archived;
    let url;
    try { url = new URL(raw, raw.startsWith('#') ? source : baseUrl); } catch { return null; }
    // The original has a live <base>, while Reader uses the location hash
    // for the saved version. Neither can rely on native fragment navigation.
    if (raw.startsWith('#') || (url.hash && url.href.slice(0,-url.hash.length) === source.href)) {
      const fragment = url.hash || '#';
      if (raw !== fragment) link.setAttribute('href',fragment);
      link.removeAttribute('target');
      link.removeAttribute('download');
      link.removeAttribute('ping');
      return fragment;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    const external = ['youtube.com', 'youtu.be', 'tiktok.com'].some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
    // Preserve fragments on external links; local fragments select snapshots.
    if (!external) url.hash = '';
    const archived = external ? null : `${archiveOrigin}/${url.href}`;
    const href = archived || url.href;
    originals.set(link, {href, archived});
    link.setAttribute('href', href);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    link.removeAttribute('download');
    return archived;
  }
  function scan(node) {
    if (node.matches?.('a[href], area[href]')) rewrite(node);
    node.querySelectorAll?.('a[href], area[href]').forEach(rewrite);
  }
  scan(root);
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') rewrite(record.target);
      else record.addedNodes.forEach(scan);
    }
  });
  observer.observe(root, {subtree:true, childList:true, attributes:true, attributeFilter:['href']});

  function jump(fragment, event) {
    event.preventDefault();
    let id = fragment.slice(1);
    try { id = decodeURIComponent(id); } catch { /* Match malformed escapes literally. */ }
    const doc = root.ownerDocument || root;
    let target = doc.getElementById(id);
    if (!target || !root.contains(target)) {
      target = [...root.querySelectorAll('a[name],[data-vs-anchor]')].find(el =>
        el.getAttribute('name') === id || el.getAttribute('data-vs-anchor') === id);
    }
    // Never let an unresolved hash select a different snapshot, jump to a
    // Voicesite control or leave the frame. Source widgets can still handle it.
    if (!target && !/^top$/i.test(id)) return;
    event.stopImmediatePropagation();
    onJump();
    if (!target) return doc.defaultView.scrollTo({top:0,behavior:'instant'});
    for (let el = target.parentElement; el && el !== root; el = el.parentElement) {
      if (el.tagName === 'DETAILS') el.open = true;
    }
    // Keep the keyboard starting point at a non-interactive heading or list
    // item until the next Tab, without putting it in the permanent tab order.
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex','-1');
      target.addEventListener('blur',() => target.removeAttribute('tabindex'),{once:true});
    }
    target.focus?.({preventScroll:true});
    const block = target.getBoundingClientRect().height > doc.defaultView.innerHeight / 2 ? 'start' : 'center';
    target.scrollIntoView({block,inline:'nearest',behavior:'instant'});
  }
  function click(event) {
    const link = event.target.closest?.('a[href], area[href]');
    if (!link) return;
    const archived = rewrite(link);
    if (!archived || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (archived.startsWith('#')) return jump(archived,event);
    event.preventDefault();
    event.stopImmediatePropagation();
    navigate(archived.slice(archiveOrigin.length));
  }
  root.addEventListener('click', click, true);
  return () => { observer.disconnect(); root.removeEventListener('click', click, true); };
}
