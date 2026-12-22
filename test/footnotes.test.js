import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {capture} from '../server/capture.js';
import {archiveLinks} from '../web/archive-links.js';
import {footnoteIndex} from '../web/footnotes.js';
import {readingSurface, splitReading} from '../web/reading.js';

const url = 'https://example.substack.com/p/story?chapter=2';
const original = `<article>
  <p>First.<span data-state="closed"><a class="footnote-anchor" data-component-name="FootnoteAnchorToDOM" id="footnote-anchor-1" href="#footnote-1" target="_self">1</a></span>
  Second.<a class="footnote-anchor" id="footnote-anchor-2" href="${url}#footnote-2"><sup>2</sup></a>
  Again.<a href="#footnote-1">1</a> Last.</p>
  <div class="footnote" data-component-name="FootnoteToDOM">
    <a id="footnote-1" href="#footnote-anchor-1" class="footnote-number">1</a>
    <div class="footnote-content"><p>A short note.</p><p>Another paragraph.</p></div>
  </div>
  <div class="footnote"><a id="footnote-2" class="footnote-number" href="${url}#footnote-anchor-2">2</a>
    <div class="footnote-content"><p><a href="/evidence">Just links.</a></p></div>
  </div>
</article>`;
const save = html => capture(url,async url => ({url,body:Buffer.from('<title>Notes</title>'+html),type:'text/html'}));

function reading(t,html,maxWords) {
  const dom = new JSDOM(html,{runScripts:'outside-only',url,pretendToBeVisual:true});
  const view = dom.window, {document} = view;
  view.Element.prototype.getClientRects = () => [{}];
  view.Highlight = class extends Set { constructor(...ranges) { super(ranges); } };
  view.CSS.highlights = new Map();
  const release = view.eval('(' + archiveLinks + ')')(document.body,url,'https://archive.example',assert.fail);
  const create = view.eval('(' + readingSurface + ')');
  let words,limited;
  const surface = create(document.body,(value,overflow) => { words = Array.from(value); limited = overflow; },
    assert.fail,undefined,maxWords,view.eval('(' + footnoteIndex + ')'));
  surface.build();
  t.after(() => { surface.destroy(); release(); view.close(); });
  function highlighted(index) {
    surface.highlight(index,'word');
    return [...view.CSS.highlights.get('voicesite-reading')][0].toString();
  }
  return {document,words,limited,highlighted};
}

test('Substack notes survive extraction, follow reference order and retain ranges for each spoken word',async t => {
  const page = await save(original);
  for (const html of [page.originalHtml,page.readerHtml]) {
    const {document,words,highlighted} = reading(t,html);
    assert.equal(splitReading(words)[0].text,'First. Footnote: A short note. Another paragraph. Second. Footnote: Just links. Again. Last.');
    assert.equal(splitReading(words.filter(word => !word.footnote))[0].text,'First. Second. Again. Last.');
    assert.deepEqual(words.filter(word => word.link).map(word => word.text),['Just','links.']);
    assert.equal(highlighted(1),'1');
    assert.equal(highlighted(2),'A');
    assert.equal(highlighted(7),'Second.');
    assert.equal(highlighted(8),'2');
    assert.equal(highlighted(11),'Again.');
    assert.equal(document.querySelector('a[href="#footnote-1"]').textContent,'1');
    assert.equal(document.querySelectorAll('a[href="#footnote-anchor-1"]').length,1);
  }
  assert.equal(reading(t,page.readerHtml,12).limited,true);
});

test('Markdown and semantic endnotes skip return arrows, normal superscripts and section links stay readable',async t => {
  const html = `<article><p>Page <sup id="fnref:one"><a href="#fn%3Aone">[1]</a></sup> continues
    <a id="src" role="doc-noteref" href="#note-A">a</a> with x<sup>2</sup> and <a href="#details">details.</a></p>
    <p id="details">Done.</p>
    <ol class="footnotes"><li id="fn:one"><p>Markdown. <a href="#fnref:one">↩</a></p></li></ol>
    <aside id="note-A" role="doc-footnote">Semantic. <a href="#src" role="doc-backlink">Return</a></aside></article>`;
  const page = await save(html);
  for (const str of [page.originalHtml,page.readerHtml]) {
    const {words} = reading(t,str);
    assert.equal(splitReading(words)[0].text,'Page Footnote: Markdown. continues Footnote: Semantic. with x 2 and details. Done.');
    assert.equal(splitReading(words.filter(word => !word.footnote))[0].text,'Page continues with x 2 and details. Done.');
  }
});

test('missing, hidden and external note targets cannot pull unrelated content into a reading',async t => {
  const {words} = reading(t,`<p>Story <a href="#footnote-7">7</a> <a href="#fn2">2</a>
    <a href="https://elsewhere.example/page#fn1">Other</a> <a href="#section">Section</a></p>
    <div hidden id="fn2">Hidden note</div><p id="section">Paragraph</p>
    <p id="fn1">Unrelated</p>`);
  assert.equal(splitReading(words)[0].text,'Story Other Section Paragraph Unrelated');
});

test('Reader destinations cannot create app IDs or import scripts, styles, event handlers or controls from a note',async () => {
  const {readerHtml} = await save(`<p id="play" data-vs-ref="0" data-help><a href="#play">Start</a>
    <a id="footnote-anchor-1" href="#footnote-1">1</a></p>
    <div class="footnote"><a id="footnote-1" href="#footnote-anchor-1">1</a>
    <div><p onclick="alert(1)" style="color:red">Text</p><script>bad()</script><a href="javascript:void(0)">Bad</a>
    <input name="voice"><button data-vs-back>click</button></div></div>`);
  const dom = new JSDOM(readerHtml);
  try {
    const d = dom.window.document;
    assert.ok(!d.querySelector('[id],[name],[class],[style],[onclick],[data-help],script,input,button,[href^="javascript:"]'));
    assert.ok(d.querySelector('[data-vs-anchor="play"]'));
    assert.equal(d.querySelectorAll('[data-vs-ref]').length,1);
    assert.ok(d.querySelector('[data-vs-footnote]').textContent.includes('Text'));
  } finally { dom.window.close(); }
});

test('a custom resource base does not send section links or footnotes to the asset host',async t => {
  const page = await save(`<base href="https://assets.example/resources/">
    <article><p><a href="#heading">Jump</a> to <a href="#named">the end</a>.
    <a href="#footnote-1" class="footnote-anchor" id="footnote-anchor-1">1</a></p>
    <h2 id="heading">Heading</h2><a name="named"></a><p>End.</p>
    <div class="footnote"><a id="footnote-1" href="#footnote-anchor-1">1</a>
    <div><p>See <a href="source">evidence.</a></p></div></div></article>`);
  const {document,words} = reading(t,page.readerHtml);
  assert.ok(document.querySelector('a[href="#heading"]'));
  assert.ok(document.querySelector('h2[data-vs-anchor="heading"]'));
  assert.ok(document.querySelector('a[data-vs-anchor="named"]:not([href])'));
  assert.ok(document.querySelector('a[href="#footnote-1"][aria-label="Footnote 1"]'));
  assert.ok(document.querySelector('a[href="#footnote-anchor-1"][aria-label="Back to reference 1"]'));
  assert.ok(document.querySelector('a[href="https://archive.example/https://assets.example/resources/source"]'));
  assert.equal(words.filter(w => w.footnote).map(w => w.text).join(' '),'Footnote: See evidence.');
});
