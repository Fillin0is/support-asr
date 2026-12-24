import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createFrontendServer } from './server.mjs';

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
function stop(server) {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
}

test('Serves only public frontend files; no backend or secret files', async () => {
  const server = createFrontendServer();
  const origin = await start(server);
  try {
    for (const path of ['/', '/style.css', '/app.js', '/transcript.js', '/api.js']) {
      const response = await fetch(origin + path);
      assert.equal(response.status, 200);
      assert.ok((await response.text()).length > 0);
    }
    assert.equal((await fetch(origin + '/.env')).status, 404);
    assert.equal((await fetch(origin + '/server.mjs')).status, 404);
    assert.equal((await fetch(origin + '/app/core/config.py')).status, 404);
    assert.equal((await fetch(origin + '/api/transcriptions/recognize_audio')).status, 405);
  } finally { await stop(server); }
});

test('Proxy preserves multipart upload and TXT/429 responses without CORS changes', async () => {
  let requestCount = 0;
  const backend = http.createServer(async (request, response) => {
    requestCount++;
    assert.equal(request.url, '/transcriptions/recognize_audio');
    assert.equal(request.method, 'POST');
    assert.match(request.headers['content-type'], /multipart\/form-data; boundary=/);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    assert.match(body, /name="file"/);
    assert.match(body, /filename="call.mp3"/);
    if (requestCount === 1) {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename="transcription.txt"', 'x-record-id': '7', 'x-recognition-id': '8' });
      response.end('=== e2e ===\n[0.00–1.00] Привет\n=== raw ===\n');
    } else {
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'Модель занята' }));
    }
  });
  const backendUrl = await start(backend);
  const frontend = createFrontendServer({ backendUrl });
  const origin = await start(frontend);
  try {
    for (const expected of [200, 429]) {
      const data = new FormData();
      data.append('file', new File(['audio test fixture'], 'call.mp3', { type: 'audio/mpeg' }));
      const response = await fetch(origin + '/api/transcriptions/recognize_audio', { method: 'POST', body: data });
      assert.equal(response.status, expected);
      if (expected === 200) {
        assert.match(await response.text(), /Привет/);
        assert.equal(response.headers.get('x-record-id'), '7');
        assert.equal(response.headers.get('x-recognition-id'), '8');
      }
      else assert.equal((await response.json()).detail, 'Модель занята');
    }
  } finally { await stop(frontend); await stop(backend); }
});

test('Proxy forwards history queries, precise PATCH and byte ranges including HEAD', async () => {
  const backend = http.createServer(async (request, response) => {
    if (request.url === '/records?limit=5&offset=10') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ items: [], total: 12 }));
    } else if (request.url === '/recognitions/8/corrections') {
      assert.equal(request.method, 'PATCH');
      let text = '';
      for await (const chunk of request) text += chunk;
      assert.equal(JSON.parse(text).expected_updated_at, '2026-12-14T12:30:00.123456Z');
      response.writeHead(409, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'stale' }));
    } else if (request.url === '/records/7/audio') {
      assert.equal(request.headers.range, 'bytes=2-5');
      response.writeHead(206, { 'content-type': 'audio/mpeg', 'content-length': 4, 'content-range': 'bytes 2-5/10', 'accept-ranges': 'bytes' });
      response.end(request.method === 'HEAD' ? undefined : '2345');
    } else response.writeHead(404).end();
  });
  const frontend = createFrontendServer({ backendUrl: await start(backend) });
  const origin = await start(frontend);
  try {
    assert.equal((await (await fetch(origin + '/api/records?limit=5&offset=10')).json()).total, 12);
    const patch = await fetch(origin + '/api/recognitions/8/corrections', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expected_updated_at: '2026-12-14T12:30:00.123456Z', edits: [] }) });
    assert.equal(patch.status, 409);
    for (const method of ['GET', 'HEAD']) {
      const audio = await fetch(origin + '/api/records/7/audio', { method, headers: { Range: 'bytes=2-5' } });
      assert.equal(audio.status, 206);
      assert.equal(audio.headers.get('content-range'), 'bytes 2-5/10');
      assert.equal(await audio.text(), method === 'GET' ? '2345' : '');
    }
    assert.equal((await fetch(origin + '/api/records/7', { method: 'DELETE' })).status, 405);
    assert.equal((await fetch(origin + '/api/admin')).status, 404);
  } finally { await stop(frontend); await stop(backend); }
});

test('Unavailable backend produces a clear 502 response', async () => {
  const closed = http.createServer();
  const backendUrl = await start(closed);
  await stop(closed);
  const frontend = createFrontendServer({ backendUrl });
  const origin = await start(frontend);
  try {
    const response = await fetch(origin + '/api/transcriptions/recognize_audio', { method: 'POST', body: 'test' });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).detail, 'Backend недоступен');
  } finally { await stop(frontend); }
});
