import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const text = path => readFile(new URL(path, import.meta.url), 'utf8');
const [html, styles, originalApp, domain] = await Promise.all([
  text('web/index.html'), text('web/styles.css'), text('web/app.mjs'), text('shared/refund.mjs'),
]);
const moduleUrl = code => 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
const path = '../shared/refund.mjs';
if (!originalApp.includes(path)) throw new Error('找不到退款规则导入');
const app = originalApp.replaceAll(path, moduleUrl(domain));
const policy = "default-src 'none'; script-src data:; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const inline = html.replace('<head>', `<head>\n  <meta name="refund-mode" content="preview">\n  <meta http-equiv="Content-Security-Policy" content="${policy}">`)
  .replace('<link rel="stylesheet" href="/styles.css">', () => `<style>\n${styles}\n</style>`)
  .replace('<script type="module" src="/app.mjs"></script>', () => `<script type="module" src="${moduleUrl(app)}"></script>`);
const output = resolve(process.argv[2] ?? 'dist/index.html');
await mkdir(dirname(output), { recursive: true });
await writeFile(output, inline, 'utf8');
console.log('已生成 ' + output);
