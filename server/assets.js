import express from 'express';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const web = fileURLToPath(new URL('../web/', import.meta.url));
// A single revision keeps CSS, relative module imports, fonts, icons and audio
// consistent. Static middleware also supports byte ranges for media seeking.
const files = readdirSync(web, {recursive:true})
  .filter(path => /\.(?:css|js|svg|png|webp|woff2|mp3)$/.test(path)).sort();
const hash = createHash('sha256');
for (const name of files) {
  hash.update(name).update('\0').update(readFileSync(resolve(web,name)));
}
const prefix = '/assets/' + hash.digest('hex').slice(0,16);
// This small, hash-authorized bootstrap still runs if a module fails to load.
// Both entry modules remove the fallback before DOMContentLoaded on success.
function bootstrap() {
  try {
    if (localStorage.getItem('voicesite.darkMode') === 'true') document.documentElement.classList.add('dark-mode');
  } catch { /* Storage is optional. */ }
  document.addEventListener('DOMContentLoaded', () => {
    const fallback = document.getElementById('startup-error');
    if (!fallback) return;
    fallback.hidden = false;
    fallback.querySelector('button').onclick = () => location.reload();
    const loading = document.getElementById('loading');
    if (loading) loading.hidden = true;
  });
}
const startup = '(' + bootstrap.toString() + ')()';
const startupHash = createHash('sha256').update(startup).digest('base64');
const policy = [
  "default-src 'self'", `script-src 'self' 'sha256-${startupHash}'`, "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http: https:", "media-src 'self' blob:",
  "object-src 'none'", "frame-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');
function page(name,loading = false) {
  let html = readFileSync(resolve(web,name),'utf8')
    .replace('<head>','<head><script>' + startup + '</script>')
    .replace('<body>', '<body><div id="startup-error" class="wrap" role="alert" hidden>Voicesite couldn’t finish loading. Check your connection and try again. <button class="button secondary">Reload page</button></div>')
    .replace(/srcset="([^"]+)"/g, (attribute,items) =>
      'srcset="' + items.replace(/\/([\w./-]+)/g, (path,name) => files.includes(name) ? prefix + path : path) + '"');
  if (loading) {
    html = html.replace('<section id="home"','<section hidden id="home"')
      .replace('id="loading" class="state-screen wrap" hidden','id="loading" class="state-screen wrap"')
      .replace('fetchpriority="high"','loading="lazy"');
  }
  html = html.replace(
    /(src|href)="\/([^"#?]+)(#[^"]*)?"/g,
    (attribute, key, path, fragment) => files.includes(path)
      ? `${key}="${prefix}/${path}${fragment || ''}"` : attribute
  );
  return (req,res) => res.set({
    'Cache-Control':'no-store',
    'Content-Security-Policy':policy,
    'X-Frame-Options':'DENY',
    'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=()',
  }).type('html').send(html);
}
const home = page('index.html');
const studio = page('studio.html');
const direct = page('index.html',true);

export function installAssets(app) {
  app.get(['/', '/index.html'], home);
  app.get(['/effect-studio', '/effect-studio/', '/studio.html'], studio);
  app.get('/favicon.ico', (req,res) => res.type('png').sendFile(resolve(web, 'favicon.png')));
  app.get('/robots.txt', (_req,res) => res.type('text').send('User-agent: *\nAllow: /$\nAllow: /assets/\nAllow: /effect-studio$\nDisallow: /\n'));
  app.use(prefix, (req,res,next) => files.includes(req.path.slice(1))
    ? next() : res.status(404).send('Asset not found.'), express.static(web, {index:false, immutable:true, maxAge:'1y'}));
  app.use('/assets', (_req,res) => res.status(404).send('Asset not found. Reload the page.'));
  app.use('/api', (_req,res) => res.status(404).json({error:'Not found.'}));
  app.use(express.static(web, {index:false,redirect:false,setHeaders:res => res.set('Cache-Control','no-cache')}));
  app.get('/{*path}', direct);
}
