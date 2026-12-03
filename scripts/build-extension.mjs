import {mkdir, copyFile, readFile, writeFile} from 'node:fs/promises';
import {readingSurface, splitReading} from '../web/reading.js';
const out = new URL('../dist/extension/', import.meta.url);
await mkdir(out, {recursive:true});
for (const file of ['manifest.json','background.js','options.html','options.js','options.css']) await copyFile(new URL('../extension/'+file, import.meta.url), new URL(file,out));
const content = await readFile(new URL('../extension/content.js', import.meta.url),'utf8');
await writeFile(new URL('content.js',out), `(() => {\nconst readingSurface = ${readingSurface.toString()};\nconst splitReading = ${splitReading.toString()};\n${content}\n})();\n`);
console.log('Load dist/extension in chrome://extensions (Developer mode → Load unpacked).');
