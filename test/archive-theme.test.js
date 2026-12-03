import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {archiveTheme} from '../server/archive-theme.js';

test('disabling the dark overlay preserves the source dark palette and inline priority', () => {
  const dom = new JSDOM('<html style="color-scheme:dark"><body style="background-color:rgb(10, 11, 12)"><p style="color:rgb(230, 231, 232)!important;transform:translateX(3px)">Source dark page</p></body></html>');
  try {
    const doc = dom.window.document;
    const setTheme = archiveTheme(doc);
    const before = [...doc.querySelectorAll('html,body,p')].map(n=>n.getAttribute('style'));
    setTheme(false);
    assert.deepEqual([...doc.querySelectorAll('html,body,p')].map(n=>n.getAttribute('style')),before);
    setTheme(true);
    assert.equal(doc.querySelector('p').style.backgroundColor,'');
    assert.equal(doc.querySelector('p').style.getPropertyValue('-webkit-text-fill-color'),'rgb(224, 229, 220)');
    assert.equal(doc.querySelector('p').style.color,'rgb(224, 229, 220)');
    setTheme(true);
    setTheme(false);
    assert.equal(doc.documentElement.style.colorScheme,'dark');
    assert.equal(doc.body.style.backgroundColor,'rgb(10, 11, 12)');
    assert.equal(doc.querySelector('p').style.color,'rgb(230, 231, 232)');
    assert.equal(doc.querySelector('p').style.getPropertyPriority('color'),'important');
    assert.equal(doc.querySelector('p').style.transform,'translateX(3px)');
    assert.equal(doc.querySelector('p').style.backgroundColor,'');
  } finally {dom.window.close();}
});
