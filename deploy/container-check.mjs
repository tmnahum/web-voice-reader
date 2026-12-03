// Run in a disposable container with the production restrictions before promotion.
import assert from 'node:assert/strict';
import {createBrowserCapture, virtualDisplay} from '../server/browser-capture.js';
import {inspectRenderedPage,serializeRenderedPage} from '../server/page-readiness.js';
import {createDesktopPool} from '../server/desktop-browser.js';
import {createBrowserProxy} from '../server/browser-proxy.js';
import {createSpeech} from '../server/speech.js';
import {createImageReading} from '../server/image-reading.js';
import {renderEffects} from '../server/effects.js';
import {execFileSync} from 'node:child_process';
const browser = createBrowserCapture({directory:'/tmp/browser-state'});
const page = await browser('https://example.com');
assert.match(page.body.toString(), /Example Domain/);
await browser.close();
console.log('Sandboxed browser capture passed.');
const desktops = createDesktopPool({directory:'/tmp/desktop-check', createDisplay:virtualDisplay, createProxy:createBrowserProxy});
try {
  const session = await desktops.acquire('https://example.com', 'example');
  await session.page.setContent(`<button style="position:absolute;left:100px;top:100px;width:200px;height:100px" onclick="this.textContent='clicked'">Test input</button>`);
  const {width,height} = session.page.captureViewport;
  assert.ok(width >= 1278 && width <= 1280 && height >= 898 && height <= 900);
  assert.deepEqual(await session.page.evaluate(() => [innerWidth,innerHeight]), [width,height]);
  await session.page.nativeInput({type:'down',x:150,y:150});
  await session.page.nativeInput({type:'up',x:150,y:150});
  await session.page.waitForFunction(() => document.querySelector('button').textContent === 'clicked');
  await session.page.setContent('<main>Loading...</main><script>setTimeout(() => {document.querySelector("main").textContent="The delayed article is now loaded and ready to archive."},250)</script>');
  assert.equal((await session.page.evaluate(inspectRenderedPage)).ready,false);
  await session.page.waitForFunction(() => document.querySelector('main').textContent.startsWith('The delayed'));
  assert.equal((await session.page.evaluate(inspectRenderedPage)).ready,true);
  const frozen = await session.page.evaluate(serializeRenderedPage);
  assert.match(frozen,/The delayed article/);
  assert.doesNotMatch(frozen,/<script/);
  // Compare actual rendering after serialization, including properties omitted
  // by the old whitelist and strong document rules that must not cross a shadow.
  await session.page.setContent(`
    <style>@layer source { #fixture span { color:purple!important } } body { margin:0 } #fixture span { color:red!important; transform:translateX(80px)!important }</style>
    <div id="fixture" style="--inherited-payload:large-inherited-value"><post-card style="display:block;width:360px"></post-card></div>
  `);
  await session.page.evaluate(() => {
    const host = document.querySelector('post-card');
    host.innerHTML = '<b slot="body">Slotted text</b>';
    host.attachShadow({mode:'open'}).innerHTML = `
      <style>
        span { display:block; color:rgb(0,128,0); transform:translateX(7px); letter-spacing:3px; text-decoration:underline; }
        slot { display:block; padding:12px; color:rgb(0,0,200); }
        svg { display:block; width:40px; height:40px; fill:rgb(10,20,30); stroke:rgb(40,50,60); stroke-width:3px; }
      </style>
      <span>Styled text</span><slot name="body"></slot><svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="12"/></svg>
    `;
  });
  const measure = () => {
    const host = document.querySelector('post-card');
    const root = host.shadowRoot || host;
    return [root.querySelector('span'), host.querySelector('b'), root.querySelector('svg')].map(node => {
      const style = getComputedStyle(node), rect = node.getBoundingClientRect();
      return {color:style.color,transform:style.transform,letterSpacing:style.letterSpacing,textDecoration:style.textDecorationLine,
        fill:style.fill,stroke:style.stroke,strokeWidth:style.strokeWidth,x:rect.x,y:rect.y,width:rect.width,height:rect.height};
    });
  };
  const before = await session.page.evaluate(measure);
  const styledSnapshot = await session.page.evaluate(serializeRenderedPage);
  assert.equal((styledSnapshot.match(/large-inherited-value/g) || []).length,1, 'inherited variable payloads must not be copied onto every element');
  await session.page.setContent(styledSnapshot);
  assert.deepEqual(await session.page.evaluate(measure),before, 'saved styles and geometry must match the live shadow tree');
  console.log('Rendered style and geometry round trip passed.');

  await session.page.setContent('<body style="color-scheme:dark"><iframe style="color-scheme:light"></iframe></body>');
  await session.page.evaluate(() => {
    document.querySelector('iframe').srcdoc = '<style>body{background:white}@media(prefers-color-scheme:dark){body{background:black}}</style><p>Captured light theme</p>';
  });
  await session.page.waitForFunction(() => document.querySelector('iframe').contentDocument?.body?.textContent.includes('Captured light theme'));
  assert.equal(await session.page.evaluate(() => getComputedStyle(document.querySelector('iframe').contentDocument.body).backgroundColor),'rgb(255, 255, 255)');

  await session.page.evaluate(() => {document.body.style.colorScheme='light'; document.querySelector('iframe').style.colorScheme='dark';});
  await session.page.waitForFunction(() => getComputedStyle(document.querySelector('iframe').contentDocument.body).backgroundColor === 'rgb(0, 0, 0)');
  console.log('Captured light and dark themes survive opposite parent themes.');

  const screenshot = await session.page.screenshot();
  assert.ok(screenshot.length > 100);
  await session.context.addCookies([{name:'desktop-check',value:'retained',url:'https://example.com',expires:Math.floor(Date.now()/1000)+3600}]);
  await desktops.release(session);
  assert.equal(await desktops.acquire('https://example.com', 'example'), session);
  await desktops.close();
  const reopened = await desktops.acquire('https://example.com', 'example');
  assert.ok((await reopened.context.cookies('https://example.com')).some(c => c.name === 'desktop-check' && c.value === 'retained'));
  console.log('Native desktop input, viewport, reuse, and profile persistence passed.');
} finally {await desktops.close();}
const speech = createSpeech();
const images = createImageReading({directory:'/tmp/image-reading'});
try {
  const source = await speech.generate({text:'Container verification.',voice:'af_bella'});
  assert.ok(source.audio && source.duration > 0);
  const result = await renderEffects({source, words:[{text:'Container'},{text:'verification.'}],settings:Object.fromEntries(['italic','caps','link'].map(k=>[k,{enabled:false,pitch:0,gain:0,stretch:1,echo:0}]))});
  assert.ok(result.audio);
  console.log('Speech and effects passed.');
  // Tiny valid PNG exercises decoding/OCR initialization without expensive captioning.
  const image = await images.read('smoke','data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=');
  assert.ok(['decorative','caption','ocr'].includes(image.kind));
  const png = execFileSync('/opt/inference/bin/python', ['-c', "from PIL import Image; import io,base64; b=io.BytesIO(); Image.new('RGB',(128,128),'white').save(b,format='PNG'); print(base64.b64encode(b.getvalue()).decode())"], {encoding:'utf8'}).trim();
  const caption = await images.read('smoke-caption', 'data:image/png;base64,' + png);
  assert.equal(caption.kind, 'caption');
  assert.ok(caption.text);
  console.log('Image worker passed.');
} finally {speech.close(); images.close();}
