import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import axe from 'axe-core';
import { speechFixture, tone } from './audio-fixture.js';
import { capture } from '../server/capture.js';
import { createApp } from '../server/index.js';
import { createStore } from '../server/store.js';

let browser;
const engine = {chromium,firefox,webkit}[process.env.TEST_ENGINE || 'chromium'];
if (!engine) throw new Error('Set TEST_ENGINE to chromium, firefox, or webkit.');
before(async () => {
  const fallback = engine === chromium ? ['/usr/bin/google-chrome','/usr/bin/chromium'] : [];
  const executablePath = [process.env.TEST_BROWSER,engine.executablePath(),...fallback].find(file => file && existsSync(file));
  browser = await engine.launch({executablePath});
});
after(async () => browser?.close());

const prose = 'The first ferry crosses the bay at dawn. Stars fade as the sun comes up over the water. ';
function article(url, revision = 1) {
  const title = 'Crossing the bay ' + revision;
  const text = prose.repeat(9);
  const readerHtml = '<p>' + text + '</p><p><a href="https://example.org/more">Next article</a></p>';
  return {
    url, finalUrl:url, title, text, readerHtml, byline:'A. Reader', blocks:[], wordCount:text.split(' ').length,
    originalHtml:`<!doctype html><html lang="en"><head><title>${title}</title><base href="${url}"></head><body><h1>${title}</h1>${readerHtml}</body></html>`,
    scriptsDisabled:true, capturedAt:new Date().toISOString(), favicons:[], assets:{missing:0},
  };
}
async function setup(t, {width = 1280, height = 850, capturePage, mobile = false, speech} = {}) {
  const store = createStore(':memory:');
  const directory = mkdtempSync(join(tmpdir(),'voicesite-browser-'));
  let calls = 0;
  const app = createApp({
    store, speechDirectory:directory, adminPassword:'browser-test',
    speech:speech || {generate:async input => tone(input)},renderEffects:async ({source}) => source,
    capturePage:capturePage || (async url => article(url,++calls)),
  });
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({viewport:{width,height},isMobile:mobile && engine !== firefox,hasTouch:mobile,baseURL:origin,reducedMotion:'reduce'});
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror',e => errors.push(e.message));
  page.on('console',msg => { if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) errors.push(msg.text()); });
  t.after(async () => {
    await context.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await app.locals.shutdown();
    rmSync(directory,{recursive:true,force:true});
    assert.deepEqual(errors, []);
  });
  return {page,store,origin};
}

async function fit(page) {
  await page.evaluate(() => document.fonts.ready);
  const overflow = await page.evaluate(() => {
    const failures = [];
    if (document.documentElement.scrollWidth > innerWidth + 1) failures.push('document');
    for (const el of document.querySelectorAll('button, select, input, a, textarea')) {
      if (!el.getClientRects().length || el.closest('.skip,.sr-only') || el.closest('[hidden]')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.left < -1 || rect.right > innerWidth + 1) failures.push(el.id || el.outerHTML.slice(0,60));
    }
    return failures;
  });
  assert.deepEqual(overflow, [], 'Controls must stay inside the viewport');
}
async function accessibility(page) {
  if (!await page.evaluate(() => !!window.axe)) await page.evaluate(axe.source);
  const issues = await page.evaluate(async () => {
    const result = await window.axe.run(document,{
      runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']},
      resultTypes:['violations'],
    });
    return result.violations.map(rule => ({rule:rule.id,nodes:rule.nodes.map(node=>[node.target,node.failureSummary])}));
  });
  assert.deepEqual(issues,[]);
}
async function submit(page, url) {
  await page.fill('#url-input',url);
  await page.locator('#capture-form button').click();
}
async function openArticle(page) {
  await page.goto('/');
  await submit(page,'example.org/story?chapter=2&view=full');
  await page.waitForSelector('#reader-mode');
  await page.waitForFunction(() => !document.getElementById('seek').disabled);
}

test('slow startup preserves typing, avoids a false empty archive and recovers a missing entry module',async t => {
  const {page,store} = await setup(t);
  const saved = store.save(article('https://example.org/start'));
  await page.addInitScript(row => {
    if (window !== window.top) return;
    localStorage.setItem('voicesite.recentlyArchived.v1',JSON.stringify([row]));
    localStorage.setItem('voicesite-studio',JSON.stringify({text:'Yesterday’s draft.'}));
  },saved);
  async function delayed(path, module, edit) {
    const gate = Promise.withResolvers();
    await page.route('**/' + module,async route => { await gate.promise; await route.continue(); },{times:1});
    try {
      await page.goto(path,{waitUntil:'commit'});
      await edit();
    } finally { gate.resolve(); }
    await page.waitForLoadState('load');
    assert.equal(await page.locator('#startup-error').count(),0);
  }
  await delayed('/','app.js',async () => {
    await page.fill('#url-input','example.org/tomorrow');
    assert.ok(await page.isDisabled('#capture-form button'));
    assert.ok(await page.locator('#archive').isHidden());
    await page.press('#url-input','Enter');
  });
  assert.equal(await page.inputValue('#url-input'),'example.org/tomorrow');
  assert.ok(await page.isEnabled('#capture-form button'));
  assert.equal(await page.locator('.archive-row').count(),1);
  assert.ok(await page.locator('.archive-row').isVisible());
  await delayed('/effect-studio','studio.js',async () => {
    await page.fill('#script','My new draft.');
    assert.ok(await page.isDisabled('#render'));
  });
  assert.equal(await page.inputValue('#script'),'My new draft.');
  assert.ok(await page.isEnabled('#render'));
  assert.match(await page.textContent('#reading'),/My new draft/);
  await page.route('**/app.js',route => route.fulfill({contentType:'text/javascript',body:''}),{times:1});
  await page.goto('/archive/'+saved.id);
  assert.ok(await page.locator('#startup-error').isVisible());
  assert.ok(await page.locator('#loading').isHidden());
  await page.click('#startup-error button');
  await page.waitForSelector('#reader-mode');
  assert.equal(await page.textContent('#header-title'),saved.title);
});

test('home, samples, theme, help, URL validation and studio navigation', async t => {
  const {page} = await setup(t);
  await page.goto('/');
  await fit(page);
  await accessibility(page);
  await page.getByRole('button',{name:'How Voicesite works'}).click();
  assert.ok(await page.locator('#help').isVisible());
  await page.keyboard.press('Escape');
  await submit(page,'not an address');
  assert.ok(await page.locator('#url-error').isVisible());
  await submit(page,'https://example.org:80/article');
  assert.ok(await page.locator('#url-error').isVisible());
  await page.locator('.sample-cover').first().click();
  await page.waitForSelector('.sample-cover[data-playing]');
  await page.locator('.sample-cover').nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-playing]').length === 1 && document.querySelectorAll('.sample-cover')[1].hasAttribute('data-playing'));
  await page.locator('.sample-caption h3 button').nth(1).click();
  await page.click('#transcript-play');
  await page.waitForSelector('.sample-cover[data-playing]',{state:'detached'});
  await page.keyboard.press('Escape');
  await page.locator('.site-header [data-theme]').click();
  await accessibility(page);
  await page.locator('.site-nav a[href="/effect-studio"]').click();
  await page.waitForSelector('#script');
  assert.ok(await page.locator('body.dark-mode').count());
  await fit(page);
  await accessibility(page);
  await page.fill('#script','A draft worth keeping.');
  await page.fill('#script','A'.repeat(601));
  assert.equal(await page.getAttribute('#script','aria-invalid'),'true');
  await page.fill('#script','A'.repeat(12_001));
  await page.click('[data-preset="expressive"]');
  assert.match(await page.textContent('#status'),/shorter passage/);
  await page.reload();
  assert.equal(await page.inputValue('#script'),'A draft worth keeping.');
  await page.click('#example');
  await page.click('[data-preset="expressive"]');
  assert.equal(await page.getAttribute('[data-preset="expressive"]','aria-pressed'),'true');
  await page.reload();
  assert.equal(await page.getAttribute('[data-preset="expressive"]','aria-pressed'),'true');
});

test('saving, sandbox narration, paused seek, reader, versions and browser-local history', async t => {
  const {page,origin} = await setup(t);
  await openArticle(page);
  assert.equal(page.url(), origin + '/https://example.org/story?chapter=2&view=full');
  await page.click('#play');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  await page.click('#play');
  await page.locator('#seek').evaluate(input => {
    input.value = Number(input.max) * .5;
    input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change'));
  });
  assert.equal(await page.getAttribute('#play','aria-label'),'Play narration');
  await page.click('#reader-mode');
  await page.waitForSelector('#reader-title');
  await page.click('#larger');
  assert.equal(await page.locator('#reader-content').evaluate(el => getComputedStyle(el).fontSize),'22px');
  await page.click('#play');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  await page.click('#speed');
  await page.click('[data-speed="1.5"]');
  await page.selectOption('#voice','am_eric');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  await page.click('#play');
  if (await page.isEnabled('#generate-speech')) await page.click('#generate-speech');
  await page.waitForFunction(() => document.getElementById('generate-speech').textContent.includes('Audio saved'));
  await fit(page);
  await accessibility(page);
  await page.click('#page-menu');
  await page.click('#recapture');
  await page.waitForFunction(() => document.getElementById('versions').options.length === 2);
  await page.click('#page-menu');
  await page.selectOption('#versions',{index:1});
  await page.waitForURL('**/*#snapshot=*');
  await page.waitForSelector('#reader-mode');
  assert.match(await page.textContent('#header-title'),/bay 1/);
  await page.click('.archive-brand');
  await page.waitForFunction(() => document.querySelectorAll('.archive-item').length === 2);
  await page.locator('.pin').last().click();
  assert.equal(await page.locator('.pin').first().getAttribute('aria-pressed'),'true');
  await page.locator('.remove').first().click();
  assert.equal(await page.locator('.archive-row').count(),1);
  await page.click('#toast button');
  assert.equal(await page.locator('.archive-row').count(),2);
  await page.fill('#search','nonexistent');
  await page.click('.empty button');
  assert.equal(await page.locator('.archive-row').count(),2);
  await page.reload();
  assert.equal(await page.locator('.archive-row').count(),2);
  await accessibility(page);
});

// Check the actual painted range. Advancing word messages alone don't mean
// that a range still points into the visible article.
function highlightedWord() {
  const range = [...(CSS.highlights?.get('voicesite-reading') || [])][0];
  return range && !range.collapsed && range.getBoundingClientRect().width > 0 ? range.toString() : '';
}

test('clicking ahead while saving shows a pausable generation state and plays the selected passage next',async t => {
  const {speech,started,finish} = speechFixture();
  const {page,store} = await setup(t,{speech});
  const paragraphs = Array.from({length:8},(_,i) => `<p>Part ${i}. ${prose.repeat(3)}</p>`);
  paragraphs[5] = '<p><span id="target">Lighthouse</span> keepers watch the shore.</p>';
  const saved = store.save({...article('https://example.org/priority'),originalHtml:paragraphs.join('')});
  await page.goto('/archive/'+saved.id);
  await page.waitForSelector('#seek:enabled');
  await page.click('#generate-speech');
  await page.waitForFunction(() => document.getElementById('generate-speech').textContent.startsWith('Saving '));
  const play = page.locator('#play');
  assert.equal(await play.innerText(),'Play');
  const request = page.waitForRequest(req => /\/chunks\/\d+$/.test(req.url()));
  await page.frameLocator('#original').locator('#target').click();
  assert.equal((await request).postDataJSON().playback,true);
  await page.waitForSelector('#play[aria-busy=true]');
  assert.equal(await play.innerText(),'Generating…');
  assert.equal(await play.isEnabled(),true);
  for (const width of [320,375,680,720,820,1024]) {
    await page.setViewportSize({width,height:800});
    await fit(page);
    assert.ok(await play.evaluate(button => {
      const text = button.querySelector('span').getBoundingClientRect();
      const bounds = button.getBoundingClientRect();
      return text.left >= bounds.left && text.right <= bounds.right && button.scrollWidth <= button.clientWidth;
    }),`Generating label must fit the button at ${width}px`);
  }
  await play.click();
  assert.equal(await play.innerText(),'Play');
  await play.click();
  assert.equal(await play.innerText(),'Generating…');
  assert.equal(started.length,1);
  finish(tone(started[0]));
  assert.match(started[1].text,/Lighthouse/);
  finish(tone(started[1]));
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  assert.equal(await play.innerText(),'Pause');
  assert.match(await page.textContent('#generate-speech'),/^Saving /);
  await play.click();
  assert.equal(await play.innerText(),'Play');
});

test('Back opens a readable original once and highlights the resumed narration',async t => {
  const {page,store} = await setup(t);
  const saved = store.save(article('https://example.org/history'));
  await page.goto('/archive/'+saved.id);
  await page.waitForSelector('#seek:enabled');
  await page.click('#play');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  await page.click('#play');
  await page.goto('/effect-studio');
  let loads = 0;
  page.on('request',request => { if (request.url().endsWith('/snapshots/'+saved.id+'/original')) loads++; });
  await page.goBack();
  await page.waitForSelector('#seek:enabled');
  assert.ok(loads <= 1, 'History and the viewer must not both reload the saved page');
  await page.click('#play');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  const frame = page.frames().find(frame => frame.url().endsWith('/original'));
  await frame.waitForFunction(highlightedWord);
  assert.ok(await frame.evaluate(highlightedWord));
});

test('a saved page keeps its spoken word across tab changes, redraws and a paused view switch',async t => {
  const {page} = await setup(t);
  let registrations = 0;
  page.on('request',request => { if (request.url().endsWith('/speech-renditions')) registrations++; });
  await openArticle(page);
  const frame = page.frames().find(frame => frame.url().endsWith('/original'));
  await page.click('#play');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  await frame.waitForFunction(highlightedWord);
  await page.click('#play');
  const word = await frame.evaluate(highlightedWord);
  assert.ok(word);
  const position = await page.inputValue('#seek');
  const before = registrations;
  await frame.evaluate(() => {
    document.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:100}));
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange'));
    const body = document.body;
    body.replaceWith(body.cloneNode(true));
    CSS.highlights.clear();
    document.querySelectorAll('style').forEach(style => style.remove());
  });
  assert.equal(await frame.evaluate(highlightedWord),'');
  await frame.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await frame.waitForFunction(highlightedWord);
  assert.equal(await frame.evaluate(highlightedWord),word);
  assert.equal(await frame.evaluate(() => [...document.querySelectorAll('style')].filter(s => s.textContent.includes('::highlight(voicesite-reading)')).length),1);
  // A responsive layout may keep both copies connected while showing only one.
  await frame.evaluate(() => {
    const old = [...CSS.highlights.get('voicesite-reading')][0].startContainer.parentElement;
    old.after(old.cloneNode(true));
    old.hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await frame.waitForFunction(highlightedWord);
  assert.equal(await frame.evaluate(highlightedWord),word);
  await page.waitForSelector('#follow-narration');
  // A temporary loading message must not become the permanent word map.
  await page.evaluate(() => {
    window.loadingWords = new Promise(resolve => {
      function check(event) {
        if (event.data?.type !== 'words' || event.data.words?.[0]?.text !== 'Loading…') return;
        window.removeEventListener('message', check);
        resolve(true);
      }
      window.addEventListener('message', check);
    });
  });
  await frame.evaluate(() => {
    window.article = document.body.cloneNode(true);
    document.body.textContent = 'Loading…';
  });
  await page.waitForFunction(() => window.loadingWords);
  assert.equal(await frame.evaluate(highlightedWord),'');
  await frame.evaluate(async () => {
    window.article.hidden = true;
    document.body.replaceWith(window.article);
    // Let the reader inspect the replacement before it becomes visible.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    window.article.hidden = false;
  });
  await frame.waitForFunction(highlightedWord);
  assert.equal(await frame.evaluate(highlightedWord),word);
  // Refreshing the article with extra words calls for a new view mapping,
  // while the original narration and its position must remain unchanged.
  await frame.evaluate(() => {
    const node = [...CSS.highlights.get('voicesite-reading')][0].startContainer;
    node.data = 'An updated introduction. ' + node.data;
  });
  await frame.waitForFunction(highlightedWord);
  assert.equal(await frame.evaluate(highlightedWord),word);
  await frame.goto(frame.url());
  await frame.waitForFunction(highlightedWord);
  assert.equal(await frame.evaluate(highlightedWord),word);
  assert.equal(await page.getAttribute('#play','aria-label'),'Play narration');
  assert.equal(await page.inputValue('#seek'),position);
  assert.equal(registrations,before);
  await page.click('#reader-mode');
  await page.waitForFunction(highlightedWord);
  assert.equal(await page.evaluate(highlightedWord),word);
  await page.evaluate(() => {
    CSS.highlights.clear();
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
  });
  assert.equal(await page.evaluate(highlightedWord),word);
  assert.ok(await page.locator('#follow-narration').isVisible());
  await page.click('#play');
  await page.waitForFunction(value => Number(document.querySelector('#seek').value) > value + .6,Number(position));
  await page.click('#play');
  assert.ok(await page.evaluate(highlightedWord));
  assert.equal(registrations,before);
});

test('Follow narration rebuilds a lost highlight on the visible text in both layouts without replaying audio',async t => {
  const {page} = await setup(t);
  let speechRequests = 0;
  page.on('request',request => {
    if (request.method() === 'POST' && request.url().includes('/speech-renditions')) speechRequests++;
  });
  await openArticle(page);
  const original = page.frames().find(frame => frame.url().endsWith('/original'));
  await page.click('#dark-mode');
  await original.waitForFunction(() => document.documentElement.style.colorScheme === 'dark');
  await page.click('#play');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  await page.click('#play');
  const position = await page.inputValue('#seek');
  const before = speechRequests;
  for (const view of [original,page]) {
    if (view === page) await page.click('#reader-mode');
    await view.waitForFunction(highlightedWord);
    const word = await view.evaluate(highlightedWord);
    await view.evaluate(() => {
      const range = [...CSS.highlights.get('voicesite-reading')][0];
      const old = range.startContainer.parentElement;
      // A layout change can hide the old passage without disconnecting its ranges.
      const visible = old.cloneNode(true);
      if (window !== window.top) visible.prepend('An updated introduction. ');
      old.after(visible);
      old.hidden = true;
      CSS.highlights.clear();
      document.querySelectorAll('style').forEach(style => {
        if (style.textContent.includes('::highlight(voicesite-reading)')) style.textContent = '';
      });
      document.body.style.minHeight = '300vh';
      document.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:100}));
      window.scrollTo({top:innerHeight,behavior:'instant'});
    });
    assert.equal(await view.evaluate(highlightedWord),'');
    await page.click('#follow-narration');
    await view.waitForFunction(highlightedWord);
    assert.equal(await view.evaluate(highlightedWord),word);
    const paint = await view.evaluate(() => {
      const range = [...CSS.highlights.get('voicesite-reading')][0];
      const rect = range.getBoundingClientRect();
      const style = getComputedStyle(range.startContainer.parentElement,'::highlight(voicesite-reading)');
      return {visible:rect.top >= 0 && rect.bottom <= innerHeight,
        color:style.color,fill:style.webkitTextFillColor,background:style.backgroundColor};
    });
    assert.ok(paint.visible);
    assert.notEqual(paint.background,'rgba(0, 0, 0, 0)');
    assert.equal(paint.fill,paint.color,'Dark mode must let the highlight set its own text color');
    assert.ok(await page.locator('#follow-narration').isHidden());
    assert.equal(await page.getAttribute('#play','aria-label'),'Play narration');
    assert.equal(await page.inputValue('#seek'),position);
    assert.equal(speechRequests,before);
  }
});

test('mobile widths, reader controls, speed, theme and editable title', async t => {
  const {page} = await setup(t,{width:390,mobile:true});
  await page.goto('/');
  const widths = [320,360,390,480,600,680,701,721,820,940,1024];
  for (const width of widths) {
    await page.setViewportSize({width,height:820});
    await fit(page);
  }
  await page.setViewportSize({width:360,height:740});
  await openArticle(page);
  await page.click('#reader-mode');
  await page.click('#dark-mode');
  await page.click('#header-title');
  await page.fill('#header-url','example.com/next');
  await page.keyboard.press('Enter');
  await page.waitForURL('**/https://example.com/next');
  await page.click('#reader-mode');
  await page.waitForSelector('#reader-content');
  await page.click('#speed');
  await page.keyboard.press('Escape');
  assert.equal(await page.getAttribute('#speed','aria-expanded'),'false');
  await page.click('#page-menu');
  for (const width of widths) {
    await page.setViewportSize({width,height:740});
    await fit(page);
  }
  await page.setViewportSize({width:360,height:740});
  await page.keyboard.press('Escape');
  await accessibility(page);
  await page.goto('/effect-studio');
  for (const width of widths) {
    await page.setViewportSize({width,height:740});
    await fit(page);
  }
});

test('a cancelled request and a failed version lookup cannot replace a later page', async t => {
  const waiting = Promise.withResolvers();
  const {page} = await setup(t, {capturePage:async url => {
    if (url.includes('slow')) await waiting.promise;
    return article(url);
  }});
  await page.goto('/');
  const started = page.waitForRequest('**/api/capture');
  await submit(page,'example.org/slow');
  await started;
  await page.click('#cancel-loading');
  await page.route('**/api/snapshots?url=*',route=>route.fulfill({status:502,contentType:'text/html',body:'unavailable'}));
  await submit(page,'example.org/fast');
  await page.waitForSelector('#reader-mode');
  waiting.resolve();
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes('Other versions'));
  assert.match(page.url(),/fast/);
  await page.click('.archive-brand');
  assert.equal(await page.locator('.archive-row').count(),1);
});

test('admin authentication, search and logout',async t => {
  const {page,store} = await setup(t);
  store.save(article('https://example.com/'));
  await page.goto('/admin/recently-archived');
  await page.waitForSelector('#admin-login');
  await accessibility(page);
  await page.fill('#admin-password','browser-test');
  await page.click('#admin-login button');
  await page.waitForSelector('#admin-list .archive-row');
  await page.fill('#admin-search','missing');
  assert.ok(await page.locator('#admin-list .empty').isVisible());
  await page.click('#admin-logout');
  await page.waitForSelector('#admin-login');
  assert.equal(await page.locator('#admin-list .archive-row').count(),0);
});

test('studio renders, seeks by word, downloads WAVs and settings, and retires old comparisons on edit',async t => {
  const {page} = await setup(t);
  await page.goto('/effect-studio');
  await page.fill('#script','The first ferry crosses the bay.');
  await page.locator('#script').evaluate(el => el.setSelectionRange(10,15));
  await page.click('[data-mark="italic"]');
  assert.equal(await page.inputValue('#script'),'The first *ferry* crosses the bay.');
  await page.click('#render');
  await page.waitForSelector('#comparison');
  await page.waitForFunction(() => [...document.querySelectorAll('audio')].every(audio => audio.duration === 4));
  await page.locator('#reading button').first().focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('processed-audio').paused);
  assert.ok(await page.locator('#processed-audio').evaluate(el => el.currentTime > .6));
  await page.selectOption('#speed','1.5');
  assert.equal(await page.locator('#processed-audio').evaluate(el => el.playbackRate),1.5);
  await page.locator('#original-audio').evaluate(el => el.play());
  await page.waitForFunction(() => document.getElementById('processed-audio').paused);
  await fit(page);
  await accessibility(page);
  for (const [selector,name] of [['#original-download','voicesite-original.wav'],['#processed-download','voicesite-effects.wav'],['#save-settings','voicesite-effects.json']]) {
    const [file] = await Promise.all([page.waitForEvent('download'),page.click(selector)]);
    assert.equal(file.suggestedFilename(),name);
    const bytes = await readFile(await file.path());
    if (name.endsWith('.json')) assert.equal(JSON.parse(bytes).text,await page.inputValue('#script'));
    else assert.equal(bytes.toString('ascii',0,4),'RIFF');
    await file.delete();
  }
  await page.locator('#effects input[type="checkbox"]').first().click();
  assert.ok(await page.locator('#comparison').isHidden());
  assert.equal(await page.getAttribute('#processed-download','href'),null);
});

test('saved pages resume locally in the right view without autoplay and allow starting over',async t => {
  const {page} = await setup(t);
  await openArticle(page);
  await page.click('#reader-mode');
  await page.waitForSelector('#reader-title');
  await page.waitForFunction(() => !document.getElementById('seek').disabled);
  await page.locator('#seek').evaluate(input => {
    input.value = Number(input.max)*.45;
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('change'));
  });
  await page.click('.archive-brand');
  await page.waitForSelector('.archive-row .resume-note');
  assert.match(await page.textContent('.resume-note'),/Resume at 4[0-9]%/);
  await page.reload();
  await page.click('.archive-row');
  await page.waitForSelector('#reader-title');
  await page.waitForFunction(() => !document.getElementById('seek').disabled);
  assert.equal(await page.getAttribute('#play','aria-label'),'Play narration');
  assert.ok(await page.locator('#seek').evaluate(el => el.valueAsNumber > Number(el.max)*.4));
  await page.getByRole('button',{name:'Start over'}).click();
  assert.equal(await page.inputValue('#seek'),'0');
  await page.click('.archive-brand');
  assert.equal(await page.locator('.resume-note').count(),0);
});

test('large version histories load in pages, including ties and a shared older version',async t => {
  const {page,store} = await setup(t,{width:360});
  const date = new Date().toISOString();
  const url = 'https://example.com/versions';
  const ids = Array.from({length:115},(_,i) => store.save({...article(url,i),capturedAt:date}).id);
  await page.goto('/archive/' + ids[3]);
  await page.click('#page-menu');
  await page.waitForSelector('#older-versions');
  assert.equal(await page.locator('#versions option').count(),51);
  assert.equal(await page.inputValue('#versions'),ids[3]);
  await page.click('#older-versions');
  await page.waitForFunction(() => document.getElementById('versions').options.length === 101);
  await page.click('#older-versions');
  await page.waitForSelector('#older-versions',{state:'hidden'});
  assert.deepEqual(await page.locator('#versions option').evaluateAll(items => items.map(item => item.value)),ids.toReversed());
  assert.equal(await page.inputValue('#versions'),ids[3]);
  await fit(page);
  await page.click('#keep-page');
  await page.click('.archive-brand');
  assert.match(await page.locator('.archive-row h3').textContent(),/bay 3$/);
});

test('cold shared links skip gallery requests, isolate old article markup and support manual link copying',async t => {
  const {page,store,origin} = await setup(t,{width:390});
  const doc = article('https://example.org/legacy');
  doc.readerHtml = '<h1>' + doc.title + '</h1><p class="hero" id="play" data-help>Morning light fills the room.</p><img src="https://example.org/legacy.jpg">';
  const {id} = store.save(doc);
  const requests = [];
  page.on('request',req => requests.push(req.url()));
  await page.addInitScript(() => {
    if (window !== window.top) return;
    Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true});
    localStorage.setItem('voicesite.darkMode','true');
  });
  await page.route('https://example.org/legacy.jpg',route => route.fulfill({status:200,body:'',contentType:'image/png'}));
  await page.goto('/archive/'+id);
  await page.waitForSelector('#reader-mode');
  assert.ok(await page.locator('html.dark-mode').count());
  assert.ok(!requests.some(url => url.includes('/media/') || url.includes('legacy.jpg')));
  await page.click('#reader-mode');
  await page.waitForSelector('#reader-content p');
  assert.equal(await page.locator('#reader h1').count(),1);
  assert.equal(await page.locator('#play').count(),1);
  assert.equal(await page.locator('#reader-content .hero, #reader-content [data-help]').count(),0);
  await page.click('#page-menu');
  await page.click('#copy-link');
  await page.waitForSelector('#share');
  assert.equal(await page.inputValue('#share-url'),origin+'/'+doc.url+'#snapshot='+id);
  await page.keyboard.press('Escape');
  await page.click('.archive-brand');
  assert.equal(await page.locator('.archive-row').count(),0);
  assert.match(await page.locator('.hero-art').evaluate(img => img.currentSrc),/\/assets\/[a-f0-9]{16}\/media\/listening-small\.webp/);
});

test('a browser without persistent storage can still save, revisit, remove and undo in the current session',async t => {
  const {page} = await setup(t,{capturePage:async url => ({...article(url),scriptsDisabled:false})});
  await page.addInitScript(() => {
    if (window !== window.top) return;
    for (const area of ['localStorage','sessionStorage']) {
      Object.defineProperty(window,area,{get(){throw new DOMException('Storage blocked','SecurityError');}});
    }
  });
  await openArticle(page);
  const saved = page.frameLocator('#original').locator('h1');
  await saved.evaluate(() => { document.cookie = 'dismissed=1; Max-Age=300; Path=/'; });
  await page.click('.archive-brand');
  await page.waitForSelector('.archive-item');
  assert.match(await page.textContent('#library-note'),/this visit only/);
  await page.click('.archive-row');
  await page.waitForSelector('#reader-mode');
  assert.equal(await saved.evaluate(() => document.cookie),'dismissed=1');
  await page.click('.archive-brand');
  await page.click('.remove');
  await page.click('#toast button');
  assert.equal(await page.locator('.archive-row').count(),1);
});

test('slow captures can be cancelled before admin sign-in, invalid pages can be retried, and word clicks start audio',async t => {
  let calls = 0;
  const {page} = await setup(t,{capturePage:async url => {
    if (!calls++) throw new Error('This page is unavailable.');
    return article(url);
  }});
  await page.goto('/');
  await page.selectOption('#capture-mode','browser');
  await submit(page,'example.org/story');
  await page.waitForSelector('.verification-dialog [data-login]');
  assert.equal(calls,0);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#capture-form');
  await page.selectOption('#capture-mode','auto');
  await submit(page,'example.org/story');
  await page.waitForSelector('#error-message');
  assert.match(await page.textContent('#error-message'),/unavailable/);
  await page.click('#retry');
  await page.waitForSelector('#reader-mode');
  await page.click('#reader-mode');
  await page.waitForFunction(() => !document.getElementById('seek').disabled);
  const {x,y} = await page.locator('#reader-content p').first().evaluate(p => {
    const range = document.createRange();
    const start = p.firstChild.data.indexOf('ferry');
    range.setStart(p.firstChild,start);
    range.setEnd(p.firstChild,start+5);
    const rect = range.getBoundingClientRect();
    return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
  });
  await page.mouse.click(x,y);
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  await page.waitForFunction(() => document.getElementById('seek').valueAsNumber > 0);
  assert.equal(calls,2);
});

test('the saved publication can initialize its own footnote hover in a sandboxed original',async t => {
  const {page,store,origin} = await setup(t);
  const url = 'https://example.substack.com/redirect';
  const finalUrl = 'https://example.substack.com/p/story?edition=2&lang=en';
  // Like Substack, the publication reads cookies and routes by location before
  // it attaches its own handlers. Neither step should need viewer privileges.
  const html = `<!doctype html><html lang="en"><head><title>At the pier</title><script>
    document.documentElement.dataset.cookies = document.cookie;
    document.cookie = 'publication=seen; path=/';
    if (location.pathname + location.search === '/p/story?edition=2&lang=en') {
      addEventListener('DOMContentLoaded', () => {
        const ref = document.querySelector('.footnote-anchor').parentElement;
        const hint = document.querySelector('#publication-hint');
        ref.onpointerenter = () => { hint.hidden = false; };
        ref.onpointerleave = () => { hint.hidden = true; };
      });
    }
  </script></head><body><article>
    <p>At the pier<span><a id="footnote-anchor-1" class="footnote-anchor" href="#footnote-1">1</a>
      <span id="publication-hint" hidden>See <a href="./schedule">the schedule</a></span></span></p>
    <p>${prose.repeat(15)}</p>
    <div class="footnote"><a class="footnote-number" id="footnote-1" href="#footnote-anchor-1">1</a>
      <p>The full note.</p></div></article></body></html>`;
  const saved = await capture(url,async requested => {
    if (requested !== url) throw new Error('No auxiliary resources');
    return {url:finalUrl,body:Buffer.from(html),type:'text/html'};
  });
  const {id} = store.save(saved);
  await page.context().addCookies([{url:origin,name:'viewer',value:'private'}]);
  await page.goto('/archive/' + id);
  await page.waitForSelector('#seek:enabled');
  const version = page.url(), frame = page.frameLocator('#original');
  const ref = frame.locator('.footnote-anchor'), hint = frame.locator('#publication-hint');
  assert.deepEqual(await ref.evaluate(() => ({
    origin:window.origin, base:document.baseURI, before:document.documentElement.dataset.cookies, after:document.cookie,
  })),{origin:'null',base:finalUrl,before:'',after:'publication=seen'});
  assert.equal(await page.evaluate(() => document.cookie),'viewer=private');
  assert.ok(await hint.isHidden());
  await ref.hover();
  await hint.waitFor({state:'visible'});
  await hint.getByRole('link').click();
  await page.waitForURL(origin + '/https://example.substack.com/p/schedule');
  await page.waitForSelector('#seek:enabled');
  await page.goBack();
  await page.waitForURL(version);
  await page.waitForSelector('#seek:enabled');
  assert.equal(await ref.evaluate(() => document.documentElement.dataset.cookies),'publication=seen');
  await ref.hover();
  await hint.waitFor({state:'visible'});
  await frame.locator('article > p').last().hover();
  await hint.waitFor({state:'hidden'});
  await ref.click();
  assert.ok(await frame.locator('.footnote-number').evaluate(el => el === document.activeElement));
  assert.equal(page.url(),version);
  assert.ok(version.endsWith('#snapshot=' + id));
  assert.equal(store.read(id).originalHtml,saved.originalHtml);
});

test('saved cookies stay with the final site and browser profile, outside shared versions and HTTP cookies',async t => {
  const {page,store,origin} = await setup(t);
  const site = 'https://first.example.org';
  function save(url,finalUrl = url) {
    const doc = article(url);
    doc.finalUrl = finalUrl;
    doc.scriptsDisabled = false;
    // An untrusted <base> cannot choose which site's storage is used.
    doc.originalHtml = `<!doctype html><html><head><base href="${site}/"><script>
      window.atStartup = document.cookie;
      window.blocked = [];
      for (const read of [() => localStorage, () => sessionStorage, () => parent.document,
          () => Object.getOwnPropertyDescriptor(Document.prototype,'cookie').get.call(document)]) {
        try { read(); } catch (error) { blocked.push(error.name); }
      }
    </script></head><body><article>${doc.readerHtml}</article></body></html>`;
    return store.save(doc).id;
  }
  const first = save('https://redirect.example.org/start',site + '/p/article');
  const next = save(site + '/p/another');
  const outsidePath = save(site + '/about');
  const sibling = save('https://second.example.org/p/another');
  const insecure = save('http://first.example.org/p/article');
  const redirect = save('https://redirect.example.org/same-address');
  const frozen = store.save(article(site + '/p/no-scripts')).id;
  const body = tab => tab.frameLocator('#original').locator('article');
  async function open(tab,id) {
    await tab.goto('/archive/' + id);
    await tab.waitForSelector('#seek:enabled');
    return body(tab).evaluate(() => window.atStartup);
  }
  const requests = [];
  page.on('request', request => requests.push(request));
  await page.context().addCookies([
    {url:origin,name:'viewer',value:'private'}, {url:site,name:'live',value:'unrelated'},
  ]);
  assert.equal(await open(page,first),'');
  const shared = page.url();
  const secret = 'preference7f248';
  const permanent = 'dismissed=' + secret;
  const all = 'reading=now; ' + permanent;
  assert.deepEqual(await body(page).evaluate((_,value) => {
    document.cookie = value + '; Max-Age=3600; Path=/; Domain=.example.org; Secure';
    document.cookie = 'reading=now';
    document.cookie = 'viewer=overwritten; Domain=voicesite.test';
    document.cookie = 'privileged=bad; HttpOnly';
    return {cookies:document.cookie,blocked,origin:window.origin,hash:location.hash};
  },permanent), {cookies:all,blocked:Array(4).fill('SecurityError'),origin:'null',hash:''});
  await page.waitForFunction(() => Object.values(sessionStorage).some(s => s.includes('reading')));
  assert.equal(await page.evaluate(() => document.cookie),'viewer=private');
  assert.deepEqual((await page.context().cookies()).map(c => c.name).sort(),['live','viewer']);
  assert.equal(await open(page,next),all);
  assert.equal(await open(page,outsidePath),permanent);
  for (const id of [sibling,insecure,redirect]) assert.equal(await open(page,id),'');
  await body(page).evaluate(() => { document.cookie = 'another=separate; Max-Age=300; Path=/'; });
  await page.waitForFunction(() => Object.values(localStorage).some(s => s.includes('separate')));
  assert.equal(await open(page,first),all);
  assert.equal(page.url(),shared);
  assert.ok(!shared.includes(secret));
  assert.ok(!JSON.stringify(store.read(first)).includes(secret));
  const replay = await page.request.get('/snapshots/' + first + '/original?cookies=1');
  const markup = await replay.text();
  assert.ok(!markup.includes(secret));
  assert.equal(markup.match(/<\/script>/gi).length,1,'saved markup cannot close the loader script early');
  assert.doesNotMatch(replay.headers()['content-security-policy'],/allow-same-origin/);
  const credentialless = await page.evaluate(() => 'credentialless' in HTMLIFrameElement.prototype);
  for (const request of requests) {
    const headers = await request.allHeaders();
    if (credentialless && request.url().includes('/original?cookies=1')) assert.equal(headers.cookie,undefined);
    const data = [request.url(),request.postData(),JSON.stringify(headers)].join(' ');
    assert.ok(!data.includes(secret),'viewer requests must not forward stored cookie values');
  }

  const other = await browser.newContext({baseURL:origin});
  t.after(() => other.close());
  const otherPage = await other.newPage();
  await otherPage.goto(shared);
  assert.equal(await body(otherPage).evaluate(() => window.atStartup),'');
  await body(otherPage).evaluate(() => { document.cookie = 'dismissed=second; Max-Age=3600; Path=/'; });
  await otherPage.waitForFunction(() => Object.values(localStorage).some(s => s.includes('dismissed')));
  assert.equal(await open(otherPage,first),'dismissed=second');
  assert.equal(await body(page).evaluate(() => document.cookie),all);

  const tab = await page.context().newPage();
  assert.equal(await open(tab,first),permanent);
  await page.click('#page-menu');
  await page.click('#clear-site-cookies');
  const cleared = tab => tab.frames().find(f => f.parentFrame() === tab.mainFrame())
    .waitForFunction(() => document.cookie === '');
  await Promise.all([cleared(tab),cleared(page)]);
  await body(page).evaluate(() => { document.cookie = 'late=ignored'; });
  assert.equal(await open(page,first),'');
  await page.click('#page-menu');
  assert.ok(await page.locator('#clear-site-cookies').isHidden());
  assert.equal(await open(page,redirect),'another=separate');
  assert.equal(await open(otherPage,first),'dismissed=second');
  assert.equal(await page.evaluate(() => document.cookie),'viewer=private');

  // Disabling scripts also disables the loader, even on an explicit request.
  const response = await page.request.get('/snapshots/' + frozen + '/original?cookies=1');
  assert.doesNotMatch(response.headers()['content-security-policy'],/allow-same-origin/);
  assert.match(response.headers()['content-security-policy'],/script-src 'nonce-/);
  assert.doesNotMatch(await response.text(),/site-cookies|document\.cookie/);
});

test('Substack footnotes and backlinks work in both layouts of a saved version, with optional inline speech',async t => {
  const {page,store} = await setup(t,{width:390,height:750,mobile:true});
  const url = 'https://example.substack.com/p/article?chapter=1';
  const doc = article(url);
  // An older Reader has neither target IDs nor the short link-only footnote.
  doc.captureVersion = 6;
  doc.readerHtml = `<p>Before.<a href="${url}#footnote-1" target="_blank">1</a> After.</p>`;
  doc.originalHtml = `<!doctype html><html lang="en"><head><base href="${url}"><title>At the pier</title></head>
    <body><article><p>Before.<span data-state="closed"><a class="footnote-anchor" id="footnote-anchor-1" href="#footnote-1" target="_self">1</a></span> After.</p>
    <p>${prose.repeat(35)}</p>
    <div class="footnote"><a id="footnote-1" class="footnote-number" href="${url}#footnote-anchor-1">1</a>
    <div class="footnote-content"><p><a href="https://example.org/source">Further details.</a></p></div></div></article>
    <div aria-hidden="true" style="height:180px"></div></body></html>`;
  const {id} = store.save(doc);
  const registrations = [], captures = [];
  page.on('request',request => {
    if (request.url().endsWith('/speech-renditions')) registrations.push(request.postDataJSON());
    if (request.url().endsWith('/api/capture')) captures.push(request.url());
  });
  await page.goto('/archive/' + id);
  await page.waitForSelector('#seek:enabled');
  const version = page.url();
  assert.ok(version.endsWith('#snapshot='+id));
  const speech = () => registrations.at(-1).words.map(w => w.text);
  assert.deepEqual(speech().slice(0,3),['Before.','After.','The']);
  assert.ok(!speech().includes('Further'));
  const original = page.frames().find(frame => frame.url().endsWith('/original'));
  for (const view of [original,page]) {
    if (view === page) {
      const registered = page.waitForRequest(request => request.url().endsWith('/speech-renditions') && request.postDataJSON().view === 'reader');
      await page.click('#reader-mode');
      await registered;
      await page.waitForSelector('#seek:enabled');
      assert.ok(!speech().includes('Further'));
    }
    const ref = view.locator('a[href="#footnote-1"]'), back = view.locator('a[href="#footnote-anchor-1"]');
    const inView = link => link.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.top > 0 && r.bottom < innerHeight-120 && document.activeElement === el;
    });
    await ref.click();
    assert.ok(await inView(back));
    await back.press('Enter');
    assert.ok(await inView(ref));
    assert.equal(page.url(),version);
    assert.equal(page.context().pages().length,1);
  }
  assert.deepEqual(captures,[]);
  assert.equal(store.read(id).readerHtml,doc.readerHtml);
  const toggle = page.getByRole('switch',{name:'Read footnotes'});
  await page.getByRole('button',{name:'Reading settings'}).click();
  assert.equal(await toggle.isChecked(),false);
  await fit(page);
  await accessibility(page);
  const next = page.waitForRequest('**/speech-renditions');
  await toggle.check();
  await next;
  await page.waitForSelector('#seek:enabled');
  assert.ok(speech().join(' ').includes('Before. Footnote: Further details. After.'));
  assert.equal(speech().filter(text => text === 'Further').length,1);
  assert.equal(await page.getAttribute('#play','aria-label'),'Play narration');
  await page.keyboard.press('Escape');
  assert.equal(await page.getAttribute('#reading-settings','aria-expanded'),'false');
  assert.ok(await page.locator('#reading-settings').evaluate(el => el === document.activeElement));
  await page.reload();
  await page.waitForSelector('#seek:enabled');
  assert.ok(speech().join(' ').includes('Before. Footnote: Further details. After.'));
  await page.click('#play');
  await page.waitForSelector('#play[data-playing][aria-busy=false]');
  const playing = page.frames().find(frame => frame.url().endsWith('/original'));
  await playing.locator('a[href="#footnote-1"]').click();
  await page.waitForSelector('#follow-narration');
  assert.equal(await page.getAttribute('#play','aria-label'),'Pause reading');
  await page.click('#play');
  await page.click('#reading-settings');
  assert.equal(await toggle.isChecked(),true);
  const filtered = page.waitForRequest('**/speech-renditions');
  await toggle.uncheck();
  await filtered;
  await page.waitForSelector('#seek:enabled');
  assert.ok(!speech().includes('Further'));
  assert.equal(await page.getAttribute('#play','aria-label'),'Play narration');
  assert.equal(page.url(),version);
});
