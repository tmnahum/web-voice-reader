import {JSDOM, VirtualConsole} from 'jsdom';

export const redditUrl = url => /(^|\.)reddit\.com$/i.test(new URL(url).hostname);

export function needsRendering(response) {
  if (!/text\/html|application\/xhtml\+xml/i.test(response.type || '')) return false;
  if (redditUrl(response.url)) return true;
  const dom = new JSDOM(response.body.toString('utf8'), {virtualConsole:new VirtualConsole()});
  try {
    const document = dom.window.document;
    const scripts = !!document.querySelector('script[src],script[type="module"],#root,#app,#__next');
    document.querySelectorAll('script,style,template,noscript,nav,header,footer,[hidden],[aria-hidden="true"]').forEach(el => el.remove());
    const text = document.body.textContent.replace(/\s+/g,' ').trim();
    return !text || (scripts && (text.length < 200 || /^(loading|please wait|enable javascript)[\s.!…]*$/i.test(text)));
  } finally {dom.window.close();}
}

// Runs in the real browser. Keep it self-contained for page.evaluate().
export function inspectRenderedPage() {
  const text = (document.body?.innerText || '').replace(/\s+/g,' ').trim();
  const post = document.querySelector('shreddit-post, .thing[data-fullname], [data-testid="post-container"]');
  const main = document.querySelector('main,[role="main"]') || post || document.querySelector('article') || document.body;
  const mainText = (main?.innerText || '').replace(/\s+/g,' ').trim();
  const loading = /^(loading|please wait|loading comments)[\s.!…]*$/i.test(mainText);
  const blocked = !post && /you.ve been blocked by network security|blocked by network policy|whoa there, pardner|log in to continue/i.test(text);
  const reddit = /(^|\.)reddit\.com$/i.test(location.hostname);
  return {title:document.title,text:text.slice(0,4000), signature:mainText.slice(0,24000),
    settleMs:reddit ? 5000 : 2000, ready:document.readyState !== 'loading' && !loading && !blocked && (reddit ? !!post && mainText.length >= 20 : mainText.length >= 20), blocked};
}

// Freeze the composed tree, including open shadow roots and slotted content.
// Source code is removed so hydration cannot replace saved content with a spinner.
export function serializeRenderedPage() {
  const output = document.implementation.createHTMLDocument('');
  const styles = new Map();
  const frozen = [], reserved = new Set();
  // An earliest important layer outranks source stylesheet selectors. Preserve
  // original inline declarations, including their higher-priority !important.
  function freezeStyle(node, clone) {
    const style = getComputedStyle(node);
    const declarations = Array.from(style).filter(property => !property.startsWith('--'));
    // Share declarations individually: elements with different widths can still
    // share hundreds of identical font, border, and layout defaults.
    const tokens = declarations.map(property => {
      const css = property + ':' + style.getPropertyValue(property) + '!important';
      if (!styles.has(css)) styles.set(css,styles.size.toString(36));
      return styles.get(css);
    });
    frozen.push([clone,tokens.join(' ')]);
    clone.style.setProperty('animation','none','important');
    clone.style.setProperty('transition','none','important');
  }
  function copy(node, inShadow = false) {
    if (node.nodeType === Node.TEXT_NODE) return output.createTextNode(node.textContent);
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const tag = node.localName;
    if (['script','noscript','template','iframe','object','embed'].includes(tag)) return null;
    if (tag === 'slot') {
      // Keep the slot's own layout and inherited styles around assigned nodes.
      const clone = output.createElement('span');
      freezeStyle(node,clone);
      const assigned = node.assignedNodes();
      for (const child of assigned.length ? assigned : node.childNodes) {const result = copy(child,inShadow); if (result) clone.append(result);}
      return clone;
    }
    if (inShadow && tag === 'style') return null;
    const clone = output.importNode(node,false);
    for (const attr of [...clone.attributes]) {
      if (attr.name.startsWith('data-vs-')) reserved.add(attr.name);
      if (/^on/i.test(attr.name) || attr.name === 'srcdoc' || /^(?:javascript|vbscript):/i.test(attr.value.trim())) clone.removeAttribute(attr.name);
    }
    if (tag === 'input') clone.setAttribute('value','');
    if (tag === 'textarea') return clone;
    if (tag === 'img' && node.currentSrc) {clone.setAttribute('src',node.currentSrc); clone.removeAttribute('srcset'); clone.setAttribute('loading','eager');}
    if (node.shadowRoot || inShadow || tag.includes('-')) {
      freezeStyle(node,clone);
    }
    for (const child of (node.shadowRoot || node).childNodes) {const result = copy(child,inShadow || !!node.shadowRoot); if (result) clone.append(result);}
    return clone;
  }
  const root = copy(document.documentElement);
  // A random layer name used to make unchanged pages look like new
  // versions. Choose a stable attribute without taking one from the author.
  if (frozen.length) {
    let n = 0;
    while (reserved.has('data-vs-archive-' + n + '-style')) n++;
    const prefix = 'vs-archive-' + n + '-';
    for (const [element,tokens] of frozen) element.setAttribute('data-' + prefix + 'style',tokens);
    const stylesheet = output.createElement('style');
    stylesheet.textContent = '@layer ' + prefix + 'snapshot {' + [...styles].map(([css,name]) =>
      '[data-' + prefix + 'style~="' + name + '"]{' + css.replaceAll('<','\\3c ') + '}').join('\n') + '}';
    root.querySelector('head').prepend(stylesheet);
  }
  return '<!doctype html>\n' + root.outerHTML;
}
