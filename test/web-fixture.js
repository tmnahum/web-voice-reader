import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = file => readFileSync(new URL('../web/' + file, import.meta.url), 'utf8');

// Run the actual application, library and theme code inside the same DOM realm.
// Media, the sandbox bridge and favicons are exercised by their own suites.
export function appFixture({player, fetch, beforeLoad} = {}) {
  const dom = new JSDOM(source('index.html'), {url:'http://localhost/', runScripts:'outside-only'});
  const {window} = dom;
  window.fetch = fetch ?? (() => { throw new Error('Unexpected request'); });
  window.scrollTo = () => {};
  window.Element.prototype.scrollIntoView = () => {};
  window.createPlayer = player || (() => ({setSnapshot() {}, setMode() {}, capturePosition() {}}));
  window.setFavicon = () => {};
  window.archiveLinks = () => {};
  window.setupSamples = () => () => {};
  beforeLoad?.(window);
  for (const file of ['common.js', 'library.js', 'site-cookies.js', 'app.js']) {
    const script = source(file).replace(/^import .*;$/gm, '').replaceAll('import.meta.url', JSON.stringify('http://localhost/'+file));
    const exports = [...script.matchAll(/export (?:async )?function (\w+)/g)].map(match => match[1]);
    if (file === 'app.js') exports.push('saveUrl','navigate');
    window.eval('(() => {\n' + script.replaceAll('export ', '') + '\nObject.assign(window, {' + exports + '});\n})();');
  }
  return dom;
}
