import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { archiveLinks } from '../web/archive-links.js';

test('YouTube and TikTok links open externally, including dynamically changed links', async () => {
  const dom = new JSDOM('<main></main>', {url:'https://archive.example/', runScripts:'outside-only'});
  try {
    const root = dom.window.document.querySelector('main');
    const paths = [];
    const release = dom.window.eval(`(${archiveLinks.toString()})`)(root, 'https://source.example/', 'https://archive.example', path => paths.push(path));
    for (const url of ['https://www.youtube.com/watch?v=123#t=30', 'https://youtu.be/123', 'https://m.youtube.com/shorts/123', 'https://www.tiktok.com/@user/video/123', 'https://vm.tiktok.com/123']) {
      const link = dom.window.document.createElement('a');
      link.href = '/article';
      root.append(link);
      await new Promise(resolve => setTimeout(resolve, 0));
      link.href = url;
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(link.href, url);
      assert.equal(link.target, '_blank');
      assert.equal(link.rel, 'noopener noreferrer');
      link.addEventListener('click', event => {
        assert.equal(event.defaultPrevented, false);
        event.preventDefault();
      });
      link.dispatchEvent(new dom.window.MouseEvent('click', {bubbles:true, cancelable:true}));
      assert.deepEqual(paths, []);
      link.href = 'https://youtube.com.example.org/article';
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(link.href, 'https://archive.example/https://youtube.com.example.org/article');
    }
    release();
  } finally { dom.window.close(); }
});

test('archived links navigate locally, support new tabs, and update dynamic links', async () => {
  const dom = new JSDOM('<a href="../next?q=a%26b#snapshot=evil"><span>Next</span></a><a href="#section">Section</a><a href="mailto:a@example.com">Email</a>', {url:'https://archive.example/snapshots/1/original', runScripts:'outside-only'});
  try {
    const paths = [];
    const release = dom.window.eval(`(${archiveLinks.toString()})`)(dom.window.document, 'https://source.example/posts/page', 'https://archive.example', path => paths.push(path));
    const [next, section, email] = dom.window.document.querySelectorAll('a');
    assert.equal(next.href, 'https://archive.example/https://source.example/next?q=a%26b');
    assert.equal(next.target, '_blank');
    assert.equal(section.getAttribute('href'), '#section');
    assert.equal(email.href, 'mailto:a@example.com');
    const click = new dom.window.MouseEvent('click', {bubbles:true, cancelable:true});
    next.firstChild.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true);
    assert.deepEqual(paths, ['/https://source.example/next?q=a%26b']);
    // Cancel default navigation after checking the modifier event reaches the link.
    next.addEventListener('click', event => { assert.equal(event.defaultPrevented, false); event.preventDefault(); });
    next.dispatchEvent(new dom.window.MouseEvent('click', {bubbles:true, cancelable:true, ctrlKey:true}));
    assert.equal(paths.length, 1);
    const added = dom.window.document.createElement('a');
    added.href = '//other.example/story';
    dom.window.document.body.append(added);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(added.href, 'https://archive.example/https://other.example/story');
    added.href = '/changed';
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(added.href, 'https://archive.example/https://source.example/changed');
    release();
  } finally { dom.window.close(); }
});

test('same-document jumps stay in the saved article, including named, encoded and dynamically inserted targets',async t => {
  const page = 'https://source.example/posts/story?chapter=1';
  const dom = new JSDOM(`<base href="https://cdn.example/assets/"><button id="play">Play</button>
    <article><a href="#fn%3A1"><sup>1</sup></a><details><summary>More</summary>
    <a id="fn:1" href="${page}#back" target="_blank">Return</a></details>
    <a name="back"></a><a href="#play">Outside</a><a href="#snapshot=oops">Missing</a>
    <a href="/posts/story?chapter=2#fn:1">Next chapter</a></article>`,
    {url:'https://archive.example/archive/123#snapshot=123',runScripts:'outside-only'});
  const view = dom.window, {document} = view;
  t.after(() => view.close());
  const root = document.querySelector('article'), paths = [], scrolled = [];
  let jumps = 0;
  view.Element.prototype.scrollIntoView = function () { scrolled.push(this); };
  const release = view.eval('(' + archiveLinks + ')')(root,page,'https://archive.example',path => paths.push(path),() => jumps++);
  const [ref,back,named,outside,missing,next] = root.querySelectorAll('a');
  ref.firstChild.click();
  assert.equal(document.activeElement,back);
  assert.equal(document.querySelector('details').open,true);
  assert.equal(back.getAttribute('href'),'#back');
  assert.ok(!back.hasAttribute('target'));
  back.click();
  assert.deepEqual(scrolled,[back,named]);
  outside.click();
  missing.click();
  assert.deepEqual(scrolled,[back,named]);
  assert.equal(view.location.hash,'#snapshot=123');
  assert.deepEqual(paths,[]);
  assert.equal(jumps,2);
  const target = document.createElement('h2');
  target.dataset.vsAnchor = 'Résumé [1]';
  root.append(target);
  outside.href = page+'#R%C3%A9sum%C3%A9%20%5B1%5D';
  await Promise.resolve();
  outside.click();
  assert.equal(scrolled.at(-1),target);
  next.click();
  assert.deepEqual(paths,['/https://source.example/posts/story?chapter=2']);
  release();
});
