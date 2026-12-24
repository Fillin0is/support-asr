import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/api.js', ['api.js', 'text/javascript; charset=utf-8']],
  ['/transcript.js', ['transcript.js', 'text/javascript; charset=utf-8']],
]);
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export function createFrontendServer({ backendUrl = 'http://127.0.0.1:8000' } = {}) {
  const backend = new URL(backendUrl);
  if (!['http:', 'https:'].includes(backend.protocol) || backend.username || backend.password) {
    throw new Error('BACKEND_URL должен быть HTTP(S)-адресом без логина и пароля.');
  }
  return http.createServer(async (request, response) => {
    for (const [key, value] of Object.entries(securityHeaders)) response.setHeader(key, value);
    const url = new URL(request.url, 'http://localhost');
    const pathname = url.pathname;
    const routes = [
      [/^\/api\/transcriptions\/recognize_audio$/, ['POST']],
      [/^\/api\/records$/, ['GET']],
      [/^\/api\/records\/\d+$/, ['GET']],
      [/^\/api\/records\/\d+\/audio$/, ['GET', 'HEAD']],
      [/^\/api\/recognitions\/\d+$/, ['GET']],
      [/^\/api\/recognitions\/\d+\/corrections$/, ['PATCH']],
    ];
    const route = routes.find(([pattern]) => pattern.test(pathname));
    if (route) {
      if (!route[1].includes(request.method)) { response.writeHead(405, { Allow: route[1].join(', ') }).end(); return; }
      const transport = backend.protocol === 'https:' ? https : http;
      const headers = { ...request.headers, host: backend.host };
      // Do not pass hop-by-hop headers across the proxy boundary.
      for (const key of ['connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'upgrade']) delete headers[key];
      const upstream = transport.request(new URL(pathname.slice(4) + url.search, backend), {
        method: request.method, headers,
      }, incoming => {
        const outgoing = { ...incoming.headers, ...securityHeaders };
        for (const key of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade']) delete outgoing[key];
        response.writeHead(incoming.statusCode || 502, outgoing);
        incoming.on('error', () => response.destroy());
        incoming.pipe(response);
      });
      upstream.on('error', () => {
        if (response.headersSent) { response.destroy(); return; }
        response.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ detail: 'Backend недоступен' }));
      });
      request.on('aborted', () => upstream.destroy());
      response.on('close', () => { if (!response.writableEnded) upstream.destroy(); });
      request.pipe(upstream);
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
    const file = files.get(pathname);
    if (!file) { response.writeHead(404).end('Not found'); return; }
    try {
      const body = await readFile(resolve(root, file[0]));
      response.writeHead(200, { 'Content-Type': file[1], 'Content-Length': body.length });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(500).end('Unable to read frontend asset');
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.FRONTEND_HOST || '127.0.0.1';
  const port = Number(process.env.FRONTEND_PORT || 5173);
  const backendUrl = process.env.BACKEND_URL || 'http://127.0.0.1:8000';
  const server = createFrontendServer({ backendUrl });
  server.on('error', error => { console.error(`Ошибка сервера: ${error.code || error.message}`); process.exitCode = 1; });
  server.listen(port, host, () => console.log(`Support ASR: http://${host}:${port}\nBackend: ${backendUrl}\nОстановка: Ctrl+C`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}
