import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { createGzip } from 'node:zlib';

const root = resolve(process.argv[2] ?? 'dist');
const port = Number(process.argv[3] ?? 4174);
const prefix = '/preview/stride/';
const media = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.pbf': 'application/vnd.mapbox-vector-tile',
  '.svg': 'image/svg+xml', '.txt': 'text/plain', '.gz': 'application/octet-stream' };

createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); }
  catch { res.writeHead(400).end(); return; }
  if (!pathname.startsWith(prefix)) { res.writeHead(404).end(); return; }
  const file = resolve(root, pathname.slice(prefix.length) || 'index.html');
  const rel = relative(root, file);
  if (isAbsolute(rel) || rel.startsWith('..')) { res.writeHead(404).end(); return; }
  let stat;
  try { stat = statSync(file); }
  catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') console.error(err);
    res.writeHead(404).end(); return;
  }
  if (!stat.isFile()) { res.writeHead(404).end(); return; }
  const suffix = extname(file), content = media[suffix] ?? 'application/octet-stream';
  const gzip = ['.js', '.css', '.html'].includes(suffix) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  const headers = { 'Content-Type': content, Vary: 'Accept-Encoding', 'Cache-Control': 'no-store',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : { 'Content-Length': stat.size }) };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(file);
  stream.on('error', (err) => { console.error(err); res.destroy(err); });
  if (gzip) stream.pipe(createGzip()).pipe(res);
  else stream.pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`Static release: http://127.0.0.1:${port}${prefix}`));
