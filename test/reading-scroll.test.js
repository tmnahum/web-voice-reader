import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readingSurface, mapReadingWords } from '../web/reading.js';

test('reading follows words near viewport edges without repeatedly scrolling or moving centered words', () => {
  const dom = new JSDOM('<article><p>One two three four five.</p></article>');
  const view = dom.window, original = new Map(), calls = [];
  for (const key of ['document','NodeFilter','getComputedStyle','CSS']) {
    original.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{configurable:true,value:key==='CSS'?{highlights:new Map()}:key==='getComputedStyle'?view.getComputedStyle.bind(view):view[key]});
  }
  let now=1000, top=300;
  Object.defineProperty(view,'innerHeight',{value:800});
  view.performance.now = () => now;
  view.matchMedia = () => ({matches:true});
  view.scrollBy = options => calls.push(options);
  view.Element.prototype.getClientRects = () => [{}];
  view.Range.prototype.getBoundingClientRect = () => ({top,bottom:top+22,width:50,height:22});
  try {
    const changes = [];
    const surface = readingSurface(document.querySelector('article'),()=>{},()=>{}, value => changes.push(value));
    surface.build();
    surface.highlight(0,'word');
    assert.equal(calls.length,0);
    top=710;surface.highlight(1,'word');
    assert.deepEqual(calls,[{top:390,behavior:'instant'}]);
    now+=100;surface.highlight(2,'word');
    assert.equal(calls.length,1); // Smooth scroll isn't restarted every word.
    now+=900;top=20;surface.highlight(3,'word');
    assert.equal(calls[1].top,-300);
    now+=900;surface.highlight(4,'none');
    assert.equal(calls.length,2);
    // Programmatic scrolling must keep following enabled.
    view.dispatchEvent(new view.Event('scroll'));
    surface.highlight(0,'word');
    assert.equal(calls.length,3);
    for (const event of [
      new view.WheelEvent('wheel', {deltaY:100}),
      new view.Event('touchmove'),
      new view.KeyboardEvent('keydown', {key:'PageDown'}),
    ]) {
      view.dispatchEvent(event);
      now += 1000;
      const before = calls.length;
      surface.highlight(1,'word');
      surface.highlight(2,'word');
      assert.equal(calls.length,before);
      assert.equal(changes.at(-1),false);
      // Resume scrolls even when the current word has not changed.
      surface.setFollowing(true);
      assert.equal(calls.length,before+1);
      assert.equal(changes.at(-1),true);
    }
    // Dragging a scrollbar suspends following, including nested scroll panels.
    document.querySelector('p').dispatchEvent(new view.Event('pointerdown', {bubbles:true}));
    document.querySelector('p').dispatchEvent(new view.Event('scroll'));
    view.dispatchEvent(new view.Event('pointerup'));
    const before = calls.length;
    now += 1000;
    surface.highlight(3,'word');
    assert.equal(calls.length,before);
    surface.setFollowing(true);
    const input = document.createElement('input');
    document.body.append(input);
    input.dispatchEvent(new view.KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true}));
    assert.equal(changes.at(-1),true);
    top = 180;
    assert.deepEqual(surface.anchor(), {index:0, top:180});
    surface.restore({index:0, top:95});
    assert.deepEqual(calls.at(-1), {top:85, behavior:'instant'});
    surface.destroy();
    view.dispatchEvent(new view.WheelEvent('wheel', {deltaY:100}));
    assert.equal(changes.at(-1),true); // Destroy removes input listeners.
  } finally {
    for(const [key,descriptor] of original) { if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key]; }
    dom.window.close();
  }
});

function readingFixture(t,html,maxWords) {
  const dom = new JSDOM(html, {pretendToBeVisual:true, runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const view = dom.window, {document} = view;
  view.Element.prototype.getClientRects = () => [{}];
  view.Highlight = class extends Set { constructor(...ranges) { super(ranges); } };
  view.CSS.highlights = new Map();
  const create = view.eval('(' + readingSurface.toString() + ')');
  const updates = [];
  const surface = create(document.body, (words,limited) => updates.push(limited ? 'limited' : words.length), () => {}, undefined, maxWords);
  return {view,document,updates,surface};
}

test('an initially hidden article is indexed when the page reveals it', async t => {
  const {view,document,updates,surface} = readingFixture(t,'<p hidden>One two three.</p>');
  surface.build();
  assert.deepEqual(updates,[0]);
  document.querySelector('p').hidden = false;
  await Promise.resolve();
  await new Promise(resolve => view.requestAnimationFrame(resolve));
  assert.deepEqual(updates,[0,3]);
  surface.highlight(2,'word');
  assert.equal([...view.CSS.highlights.get('voicesite-reading')][0].toString(),'three.');
  surface.destroy();
});

test('an oversized replacement is not scanned again on every styling change', async t => {
  const {view,document,updates,surface} = readingFixture(t,'<p hidden>One two three.</p>',2);
  surface.build();
  const article = document.querySelector('p');
  article.hidden = false;
  await Promise.resolve();
  await new Promise(resolve => view.requestAnimationFrame(resolve));
  assert.deepEqual(updates,[0,'limited']);
  article.classList.add('finished');
  await Promise.resolve();
  await new Promise(resolve => view.requestAnimationFrame(resolve));
  assert.deepEqual(updates,[0,'limited']);
  surface.destroy();
});

test('the reader ignores unrelated updates, batches range repairs, and cancels them on teardown', async t => {
  const {view,document,updates,surface} = readingFixture(t,'<p>One two three.</p><aside aria-hidden="true">News</aside>');
  const frames = new Map();
  let requests = 0;
  view.requestAnimationFrame = fn => { frames.set(++requests,fn); return requests; };
  view.cancelAnimationFrame = id => frames.delete(id);
  surface.build();
  surface.highlight(1,'word');
  const article = document.querySelector('p');
  document.querySelector('aside').textContent = 'Other news';
  await Promise.resolve();
  assert.equal(requests,0);
  for (let i = 0; i < 5; i++) {
    article.textContent = 'One two three.';
    await Promise.resolve();
  }
  assert.equal(requests,1);
  const repair = frames.get(1);
  frames.delete(1);
  repair();
  const [range] = view.CSS.highlights.get('voicesite-reading');
  assert.equal(range.startContainer,article.firstChild);
  assert.equal(range.toString(),'two');
  assert.deepEqual(updates,[3]);
  article.textContent = 'One two three.';
  await Promise.resolve();
  assert.equal(frames.size,1);
  surface.destroy();
  article.textContent = 'After teardown.';
  document.dispatchEvent(new view.Event('visibilitychange'));
  await Promise.resolve();
  assert.equal(frames.size,0);
  assert.equal(view.CSS.highlights.size,0);
});

test('view mapping follows article context past removed navigation and repeated words', () => {
  const words = text => text.split(' ').map(text => ({text}));
  const original = words('Home News Read this story now Title Read this story about science today Footer');
  const reader = words('Title Read this story about science today');
  const mapped = mapReadingWords(original, reader);
  assert.deepEqual(mapped.slice(6, 13), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(mapReadingWords(reader, original), [6, 7, 8, 9, 10, 11, 12]);
  assert.equal(mapped[0], -1);
  assert.deepEqual(mapReadingWords(reader, reader), [0, 1, 2, 3, 4, 5, 6]);
});

test('a repeated word in a book still follows its distinctive neighbors after navigation is removed',() => {
  const repeated = {text:'the'};
  const reader = Array(100_000).fill(repeated);
  reader[50100] = {text:'lighthouse'};
  const original = [...Array(200).fill({text:'Menu'}),...reader];
  const mapped = mapReadingWords(original,reader);
  assert.equal(mapped[0],-1);
  assert.equal(mapped[50299],50099);
  assert.equal(mapped[50300],50100);
  assert.equal(mapped[50301],50101);
  assert.equal(mapped.at(-1),99999);
});
