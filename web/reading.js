// Runs in both the clean reader and the sandboxed saved page. No parent DOM access.
export function readingSurface(root, onWords, onClick, onFollowChange = () => {}, maxWords = Infinity, indexNotes) {
  let words = [], ranges = [], sentence = 0, previousBlock, lastHighlight, lastScroll = -Infinity;
  const view = root.ownerDocument.defaultView;
  const tracksBody = root === document.body;
  let lastImageText, repairFrame, waitingForText;
  let byNode = new WeakMap();
  const highlightedImages = new Set();
  let following = true, activeIndex = -1, activeMode = 'word', pointerDown = false;
  function setFollowing(value) {
    if (following !== value) { following = value; onFollowChange(value); }
    if (value) {
      lastScroll = -Infinity;
      if (ranges[activeIndex] && activeMode !== 'none') keepInView(ranges[activeIndex].range);
    }
  }
  function manualScroll() { setFollowing(false); }
  function keyScroll(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
        event.target.closest?.('input,textarea,select,button,[contenteditable]:not([contenteditable="false"])')) return;
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) manualScroll();
  }
  function pointerStart(event) {
    pointerDown = true;
    // Native scrollbar presses may not produce a later pointer movement.
    const el = event.target;
    if (el === document.documentElement && event.clientX >= el.clientWidth) manualScroll();
    else if (el instanceof view.Element && el.scrollHeight > el.clientHeight && el.offsetWidth > el.clientWidth) {
      const bounds = el.getBoundingClientRect();
      if (event.clientX >= bounds.left + el.clientLeft + el.clientWidth) manualScroll();
    }
  }
  function pointerEnd() { pointerDown = false; }
  function draggedScroll() { if (pointerDown) manualScroll(); }
  const listeners = [['wheel', manualScroll], ['touchmove', manualScroll], ['keydown', keyScroll],
    ['pointerdown', pointerStart], ['pointerup', pointerEnd], ['pointercancel', pointerEnd],
    ['blur', pointerEnd], ['scroll', draggedScroll]];
  listeners.forEach(([type, handler]) => view.addEventListener(type, handler, {capture:true, passive:true}));
  const style = document.createElement('style');
  function installStyle() {
    style.textContent = '::highlight(voicesite-reading){background:#dce7a5;color:#203427} .voicesite-image-reading{outline:4px solid #9aae56!important;outline-offset:4px}';
    document.head?.append(style);
  }
  installStyle();
  function imageSource(img) { return img.getAttribute('src') || img.currentSrc || ''; }
  function images() {
    return [...new Set([...root.querySelectorAll('img')].filter(img =>
      !img.closest('[hidden],[aria-hidden="true"],[role="presentation"],[role="none"]') &&
      img.getClientRects().length && getComputedStyle(img).visibility !== 'hidden' &&
      getComputedStyle(img).display !== 'none'
    ).map(imageSource).filter(Boolean))];
  }
  function imageReading(node, result) {
    const alt = node.getAttribute('alt')?.trim();
    if (!result) return alt ? `Image: ${alt}` : 'Image';
    if (typeof result === 'string') return alt || result || '';
    const description = alt || (result.kind === 'caption' ? `Image: ${result.text}` : '');
    const embedded = result.ocrText || (result.kind === 'ocr' ? result.text : '');
    return [description, embedded ? `Text in image: ${embedded}` : ''].filter(Boolean).join(' ');
  }
  function cancelRepair() {
    if (repairFrame != null) view.cancelAnimationFrame(repairFrame);
    repairFrame = null;
  }
  function visible(element) {
    if (element.closest('script,style,noscript,textarea,input,select,button,[hidden],[aria-hidden="true"],svg,.article-meta,.article-end')) return false;
    return element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).display !== 'none';
  }
  // Visit a note in place of its first visible reference. Leave the DOM in
  // source order so links, selections and the site's own scripts still work.
  function* readingOrder() {
    const notes = indexNotes?.(root);
    const visited = new Set();
    const filter = notes?.references.size || notes?.backlinks.size ? node => {
      if (notes.bodies.has(node) || notes.backlinks.has(node) || notes.references.has(node.parentNode)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    } : null;
    function* walk(container, marker = null) {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, filter);
      let node;
      while ((node = walker.nextNode())) {
        if (notes?.references.has(node)) {
          const body = notes.references.get(node);
          if (!marker && body && !visited.has(body) && visible(node)) {
            visited.add(body);
            yield* walk(body,node);
          }
        } else if (node.nodeType === 3 || node.tagName === 'IMG') yield {node,marker};
      }
    }
    yield* walk(root);
  }
  function build(imageText = Object.create(null), repair = false) {
    cancelRepair();
    if (!repair) watchContent(false);
    lastImageText = imageText;
    if (tracksBody && !document.body) return watchContent(true);
    const previous = words, index = activeIndex, mode = activeMode;
    if (tracksBody && root !== document.body) {
      root.removeEventListener('click', click, true);
      root = document.body;
      root.addEventListener('click', click, true);
    }
    highlight(-1, 'word');
    lastHighlight = null; words = []; ranges = []; sentence = 0; previousBlock = null;
    byNode = new WeakMap();
    let previousNote = null;
    for (const {node,marker} of readingOrder()) {
      const isImage = node.nodeType === 1 && node.tagName === 'IMG';
      if (!isImage && !/\S/u.test(node.data)) continue;
      const element = isImage ? node : node.parentElement;
      if (isImage && element.closest('[role="presentation"],[role="none"]')) continue;
      if (!visible(element)) continue;
      const text = isImage ? imageReading(node, imageText[imageSource(node)]) : node.textContent;
      const block = element.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,pre,div,article') || root;
      if (marker !== previousNote || block !== previousBlock || isImage) sentence++;
      previousBlock = block;
      if (marker && marker !== previousNote && words.length < maxWords) {
        const range = document.createRange();
        range.selectNodeContents(marker);
        ranges.push({range,marker});
        words.push({text:'Footnote:',sentence,link:false,footnote:true});
      }
      previousNote = marker;
      const first = words.length;
      const link = !!element.closest('a[href]');
      for (const match of text.matchAll(/\S+/gu)) {
        // Long unspaced passages and URLs must fit the worker's input limit
        // without splitting a surrogate pair or losing their DOM offsets.
        const end = match.index + match[0].length;
        for (let start = match.index; start < end;) {
          if (words.length === maxWords) {
            words = []; ranges = []; byNode = new WeakMap();
            watchContent(false);
            onWords(words,true);
            return;
          }
          let at = Math.min(start + 450, end);
          if (at < end && /[\uDC00-\uDFFF]/.test(text[at])) at--;
          const range = document.createRange();
          if (isImage) range.selectNode(node);
          else { range.setStart(node, start); range.setEnd(node, at); }
          ranges.push({range, image:isImage ? node : null});
          const word = {text:text.slice(start,at), sentence, link};
          if (marker) word.footnote = true;
          words.push(word);
          start = at;
        }
        if (/[.!?][”’"')\]]*$/.test(match[0])) sentence++;
      }
      if (first < words.length) byNode.set(node, {first,end:words.length});
      if (isImage) sentence++;
    }
    if (repair && !words.length) {
      // A redraw may remove the article and insert its replacement later.
      // Wait for another change without publishing a transient empty view.
      watchContent(true);
      activeIndex = index;
      activeMode = mode;
      return;
    }
    if (repair && previous.length === words.length && words.every((word,i) => word.text === previous[i].text && word.footnote === previous[i].footnote)) {
      // The nodes changed but the narration and word indices are still valid.
      highlight(index, mode);
    } else {
      // A fresh frame may initially have no text. During a redraw, a loading
      // message can also arrive before the spoken passage is rendered.
      watchContent(!words.length || (repair && (index >= 0 || previous.length > 0)));
      onWords(words);
    }
  }

  // Live DOM ranges collapse when scripts replace text, even with identical
  // content. Check the spoken word rather than rescanning on every mutation.
  function stale(index) {
    const entry = ranges[index];
    if (!entry) return false;
    const {range, image, marker} = entry;
    if (marker) return !marker.isConnected || range.startContainer !== marker;
    if (range.collapsed || !range.startContainer.isConnected) return true;
    if (image) return !image.isConnected;
    const node = range.startContainer;
    return node !== range.endContainer || node.nodeType !== 3 ||
      node.data.slice(range.startOffset,range.endOffset) !== words[index].text;
  }
  function scheduleRepair() {
    if (repairFrame != null || document.hidden) return;
    repairFrame = view.requestAnimationFrame(() => {
      repairFrame = null;
      if (!document.body || !view.innerWidth || !view.innerHeight) return;
      build(lastImageText, true);
    });
  }
  const changes = new view.MutationObserver(records => {
    if (stale(activeIndex) || (waitingForText && records.some(record =>
      record.type !== 'childList' || record.addedNodes.length))) scheduleRepair();
  });
  function watchContent(waiting) {
    if (waitingForText === waiting) return;
    waitingForText = waiting;
    const options = {subtree:true,childList:true,characterData:true};
    // An article may be mounted hidden, then revealed without adding nodes.
    // Only watch styling changes while the spoken passage is missing.
    if (waiting) options.attributeFilter = ['hidden','aria-hidden','class','style'];
    changes.observe(tracksBody ? document : root, options);
  }
  watchContent(false);
  function repaint() {
    if (document.hidden) return;
    cancelRepair();
    lastScroll = -Infinity;
    // A layout switch can hide the old copy without disconnecting its text.
    // Check geometry on return, outside the page's mutation observer.
    const range = ranges[activeIndex]?.range;
    if (waitingForText || stale(activeIndex) || range?.getClientRects?.().length === 0) return scheduleRepair();
    if (activeIndex < 0) return;
    lastHighlight = null;
    highlight(activeIndex,activeMode);
  }
  document.addEventListener('visibilitychange', repaint);
  view.addEventListener('pageshow', repaint);
  function keepInView(range) {
    const view = root.ownerDocument.defaultView;
    if (!following || !range.getBoundingClientRect || view.performance.now() - lastScroll < 800) return;
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const behavior = view.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    // Some saved pages put the article inside their own scrolling panel.
    let element = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    for (; element && element !== document.body && element !== document.documentElement; element = element.parentElement) {
      if (!/(auto|scroll)/.test(getComputedStyle(element).overflowY) || element.scrollHeight <= element.clientHeight) continue;
      const bounds = element.getBoundingClientRect();
      const bottom = Math.min(rect.bottom, rect.top + 40);
      if (rect.top < bounds.top + 24 || bottom > bounds.bottom - Math.min(100, bounds.height * .2)) {
        const delta = rect.top - bounds.top - bounds.height * .4;
        if (delta > 0 ? element.scrollTop >= element.scrollHeight - element.clientHeight : element.scrollTop <= 0) continue;
        element.scrollBy({top:delta, behavior});
        lastScroll = view.performance.now();
        return;
      }
    }
    const height = view.visualViewport?.height || view.innerHeight;
    const top = view.visualViewport?.offsetTop || 0;
    // Leave space for the top header and bottom reading controls. Move the
    // active line into the middle rather than nudging on every spoken word.
    if (rect.top < top + 62 || Math.min(rect.bottom, rect.top + 40) > top + height - Math.max(125, height * .2)) {
      view.scrollBy({top:rect.top - top - height * .4, behavior});
      lastScroll = view.performance.now();
    }
  }
  function highlight(index, mode, rebuild = false) {
    if (words[index]?.footnote !== words[activeIndex]?.footnote) lastScroll = -Infinity;
    activeIndex = index; activeMode = mode;
    // A page can empty the stylesheet or hide a passage without removing
    // either node. Manual sync rebuilds both even for the same spoken word.
    if (rebuild) {
      installStyle();
      return build(lastImageText, true);
    }
    if (index >= 0 && stale(index)) return scheduleRepair();
    const key = `${mode}:${index}`;
    if (key === lastHighlight) return;
    lastHighlight = key;
    view.CSS?.highlights?.delete('voicesite-reading');
    for (const image of highlightedImages) image.classList.remove('voicesite-image-reading');
    highlightedImages.clear();
    if (mode === 'none' || !words[index]) return;
    watchContent(false);
    if (!style.isConnected) installStyle();
    const selected = mode === 'sentence' ? ranges.filter((_, i) => words[i].sentence === words[index].sentence) : [ranges[index]];
    if (view.Highlight && view.CSS?.highlights) view.CSS.highlights.set('voicesite-reading', new view.Highlight(...selected.map(x => x.range)));
    for (const {image} of selected) {
      if (!image) continue;
      highlightedImages.add(image);
      image.classList.add('voicesite-image-reading');
    }
    keepInView(ranges[index].range);
  }
  function click(event) {
    if (event.target.closest?.('a[href],area[href],button,select,textarea,input,label,summary,[role="button"],[role="link"],[role="switch"],[contenteditable]:not([contenteditable="false"])')) return;
    if (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !view.getSelection()?.isCollapsed) return;
    const {clientX:x,clientY:y} = event;
    const contains = ({range}) => [...range.getClientRects()].some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
    let index = byNode.get(event.target)?.first ?? -1;
    if (index < 0 && (document.caretPositionFromPoint || document.caretRangeFromPoint)) {
      const caret = document.caretPositionFromPoint?.(x,y) ?? document.caretRangeFromPoint?.(x,y);
      const span = byNode.get(caret?.offsetNode ?? caret?.startContainer);
      if (!span) return;
      const offset = caret.offset ?? caret.startOffset;
      let lo = span.first, hi = span.end;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ranges[mid].range.endOffset < offset) lo = mid + 1;
        else hi = mid;
      }
      if (lo < span.end && contains(ranges[lo])) index = lo;
    } else if (index < 0) index = ranges.findIndex(contains);
    if (index < 0) return;
    event.preventDefault(); event.stopPropagation(); onClick(index);
  }
  root.addEventListener('click', click, true);
  function anchor() {
    const height = view.innerHeight;
    const first = ranges[0]?.range.getBoundingClientRect();
    if (first && first.top >= 0 && first.top < 55 && !view.scrollY) return {index:0,top:0,atTop:true};
    const index = ranges.findIndex(({range}) => {
      const rect = range.getBoundingClientRect();
      return rect.height && rect.top >= 55 && rect.top < height;
    });
    return index < 0 ? null : {index, top:ranges[index].range.getBoundingClientRect().top};
  }
  function restore(anchor) {
    if (anchor?.atTop) {
      if (view.scrollY) view.scrollTo({top:0,behavior:'instant'});
      return;
    }
    const range = ranges[anchor?.index]?.range;
    if (!range) return;
    let element = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    for (; element && element !== document.body && element !== document.documentElement; element = element.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight) {
        element.scrollBy({top:range.getBoundingClientRect().top - Math.max(element.getBoundingClientRect().top + 24, anchor.top), behavior:'instant'});
      }
    }
    view.scrollBy({top:range.getBoundingClientRect().top - anchor.top, behavior:'instant'});
    lastScroll = -Infinity;
  }
  return {build, images, highlight, setFollowing, anchor, restore, destroy() {
    changes.disconnect();
    cancelRepair();
    document.removeEventListener('visibilitychange', repaint);
    view.removeEventListener('pageshow', repaint);
    listeners.forEach(([type, handler]) => view.removeEventListener(type, handler, true));
    root.removeEventListener('click', click, true); highlight(-1); style.remove();
  }};
}

export function splitReading(words, start = 0, limit = 450, firstLimit = limit) {
  const chunks = [];
  for (let i = start; i < words.length;) {
    const begin = i;
    const chunkLimit = i === start ? firstLimit : limit;
    let length = 0, boundary = -1;
    while (i < words.length && (length + words[i].text.length + 1 <= chunkLimit || i === begin)) {
      length += words[i].text.length + 1;
      i++;
      if (i === words.length || words[i].sentence !== words[i - 1].sentence) boundary = i;
    }
    if (boundary > begin) i = boundary;
    chunks.push({start: begin, text: words.slice(begin, i).map(w => w.text).join(' ')});
  }
  return chunks;
}

// Timings are sorted by start time. A seek or slow frame may skip many words.
export function wordAtTime(timings, time) {
  let low = 0, high = timings.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (timings[mid].start <= time) low = mid + 1;
    else high = mid;
  }
  const word = timings[low - 1];
  return word && time < word.end ? word : null;
}

// Audio timeline seconds: playback rate changes how fast this clock advances.
export function readingProgress(wordCount, chunks, index = 0, position = null, completed = false) {
  const parts = chunks?.length ? chunks : [{start:0}];
  let total = 0, current = 0, estimated = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i], end = parts[i + 1]?.start ?? wordCount;
    const count = Math.max(0, end - part.start);
    const known = Number.isFinite(part.duration) && part.duration >= 0;
    const duration = known ? part.duration : count / 3;
    estimated ||= !known;
    total += duration;
    if (position) {
      if (i < position.chunk) current += duration;
      else if (i === position.chunk) current += Math.max(0, Math.min(duration, position.time));
    } else {
      current += duration * Math.max(0, Math.min(1, count ? (index - part.start) / count : 0));
    }
  }
  return {current:completed ? total : Math.min(current, total), total, estimated};
}

// Keep the target inside the selected part when an estimate is replaced by
// its actual duration. A seek into an ungenerated clip should not drift into
// adjacent clips as more audio becomes available.
export function seekPoint(wordCount, chunks, seconds) {
  const parts = chunks?.length ? chunks : [{start:0}];
  let remaining = Math.max(0, seconds);
  for (const [i, part] of parts.entries()) {
    const count = (parts[i + 1]?.start ?? wordCount) - part.start;
    const duration = Number.isFinite(part.duration) && part.duration >= 0 ? part.duration : count / 3;
    if (remaining < duration || i === parts.length - 1) {
      const fraction = duration ? Math.min(1, remaining / duration) : 0;
      return {
        index:part.start + Math.max(0, Math.min(count - 1, Math.floor(count * fraction))),
        fraction, position:{chunk:i, time:fraction * duration},
      };
    }
    remaining -= duration;
  }
}

export function formatReadingTime(seconds) {
  const value = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(value / 3600), minutes = Math.floor(value / 60) % 60;
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(value % 60).padStart(2, '0')}`;
}

// Match surrounding text as well as the word, so repeated headings and common
// words map to the article rather than navigation stripped by reader mode.
export function mapReadingWords(source, target) {
  if (source === target || (source.length === target.length && source.every((word, i) => word.text === target[i].text && !!word.footnote === !!target[i].footnote))) return source.map((_, i) => i);
  // Do not match an omitted note to the same word elsewhere in the article.
  const key = word => word?.footnote ? 'note ' + word.text : word?.text;
  const occurrences = new Map();
  target.forEach((word, i) => {
    const id = key(word);
    const list = occurrences.get(id) || [];
    list.push(i); occurrences.set(id, list);
  });
  return source.map((word, i) => {
    let best = -1, score = -Infinity;
    let candidates = occurrences.get(key(word)) || [];
    // Common words can have thousands of matches. Look near the proportional
    // position and use less frequent neighbors to recover displaced passages.
    if (candidates.length > 48) {
      const expected = i * target.length / source.length;
      let lo = 0, hi = candidates.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (candidates[mid] < expected) lo = mid + 1;
        else hi = mid;
      }
      candidates = candidates.slice(Math.max(0,lo - 6), lo + 6);
      for (let delta = -4; delta <= 4; delta++) {
        const neighbors = occurrences.get(key(source[i + delta]));
        if (!neighbors || neighbors.length > 6) continue;
        for (const neighbor of neighbors) {
          if (key(target[neighbor - delta]) === key(word)) candidates.push(neighbor - delta);
        }
      }
    }
    for (const candidate of candidates) {
      let value = 0;
      for (let offset = -4; offset <= 4; offset++) {
        if (source[i + offset] && source[i + offset].text === target[candidate + offset]?.text) value += 5 - Math.abs(offset);
      }
      value -= Math.abs(i / source.length - candidate / target.length) * .1;
      if (value > score) { score = value; best = candidate; }
    }
    return best;
  });
}
