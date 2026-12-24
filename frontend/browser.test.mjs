// Optional browser check against fixtures only. No real DB, audio or model writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createFrontendServer } from './server.mjs';

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
async function stop(server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }

test('History, edits, reload, conflict, repeat recognition, failure and narrow layout', {
  skip: !process.env.ASR_BROWSER_MODULE,
  timeout: 60000,
}, async () => {
  const module = await import(process.env.ASR_BROWSER_MODULE);
  const puppeteer = module.puppeteer || module.default || module;
  const stamp = '2026-12-14T12:30:00.123456Z';
  const result = text => Object.fromEntries(['e2e', 'raw'].map(v => [v, { text, segments: [{ id: 0, start: 0, end: 2, text }] }]));
  const makeRun = (id, recordId, text, status = 'completed') => ({ id, record_id: recordId, status, model_name: 'test', created_at: stamp, updated_at: stamp, processing_seconds: 0.5, error_message: status === 'failed' ? 'Тестовый сбой' : null, parameters: {}, result: status === 'completed' ? result(text) : null, corrections: {} });
  const runs = [makeRun(11, 1, 'Здравствуйте, СВХ.'), makeRun(10, 1, 'Предыдущий результат'), makeRun(21, 2, '', 'failed'), makeRun(31, 3, '', 'processing')];
  const records = [1, 2, 3].map(id => ({ id, filename: `call-${id}.mp3`, size_bytes: 7, duration_seconds: 2, created_at: stamp }));
  let forceConflict = false, occupied = false, finishPending = false;
  const fixture = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('content-type', 'application/json');
    const send = value => res.end(JSON.stringify(value));
    if (url.pathname === '/records') {
      const items = records.map(record => {
        const latest = runs.find(run => run.record_id === record.id);
        return { ...record, latest_recognition_id: latest.id, latest_status: latest.status };
      });
      return send({ items, total: items.length, limit: 5, offset: 0 });
    }
    const recordId = Number(url.pathname.match(/^\/records\/(\d+)/)?.[1]);
    if (url.pathname.endsWith('/audio')) {
      res.setHeader('content-type', 'audio/mpeg');
      return res.end('fixture');
    }
    if (recordId) return send({ ...records.find(record => record.id === recordId), recognitions: runs.filter(run => run.record_id === recordId) });
    const runId = Number(url.pathname.match(/^\/recognitions\/(\d+)/)?.[1]);
    if (runId) {
      const run = runs.find(item => item.id === runId);
      if (req.method === 'PATCH') {
        let text = '';
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text);
        if (forceConflict || body.expected_updated_at !== run.updated_at) {
          res.statusCode = 409;
          return send({ detail: 'stale' });
        }
        for (const edit of body.edits) {
          const values = run.corrections[edit.variant] ||= {};
          if (edit.text === run.result[edit.variant].segments[0].text) delete values[edit.segment_id];
          else values[edit.segment_id] = edit.text;
          if (!Object.keys(values).length) delete run.corrections[edit.variant];
        }
        run.updated_at = '2026-12-14T12:31:00.654321Z';
      }
      if (runId === 31 && finishPending) { run.status = 'completed'; run.result = result('Готово после ожидания'); }
      return send(run);
    }
    if (url.pathname === '/transcriptions/recognize_audio') {
      for await (const chunk of req) { /* Drain multipart fixture. */ }
      if (occupied) { res.statusCode = 429; return send({ detail: 'busy' }); }
      runs.unshift(makeRun(12, 1, 'Повторное распознавание'));
      res.setHeader('content-type', 'text/plain');
      res.setHeader('x-record-id', '1');
      res.setHeader('x-recognition-id', '12');
      return res.end('=== e2e ===\n[0.00–2.00] Повторное распознавание\n=== raw ===\n[0.00–2.00] Повторное распознавание');
    }
    res.statusCode = 404;
    send({ detail: 'not found' });
  });
  const backendUrl = await start(fixture);
  const frontend = createFrontendServer({ backendUrl });
  const origin = await start(frontend);
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true, executablePath: process.env.ASR_BROWSER_EXECUTABLE, args: ['--no-first-run', '--disable-background-networking'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    const waitText = value => page.waitForFunction(text => document.querySelector('#segments textarea')?.value === text, { timeout: 10000 }, value);
    const edit = value => page.$eval('#segments textarea', (element, text) => { element.value = text; element.dispatchEvent(new Event('input', { bubbles: true })); }, value);
    await page.goto(origin);
    await page.waitForSelector('.record-item');
    for (const removed of ['Рабочее пространство', 'Локальное распознавание', 'Запись отправляется', 'Правки остаются в этой вкладке', 'Проверка и редактирование расшифровок']) {
      assert.equal(await page.evaluate(text => document.body.innerText.includes(text), removed), false);
    }
    await page.click('.record-item');
    await waitText('Здравствуйте, СВХ.');
    await edit('Исправленный текст');
    await page.click('#save-edits');
    await page.waitForFunction(() => document.querySelector('#edit-count').textContent === 'Правки сохранены');
    assert.equal(runs.find(run => run.id === 11).result.e2e.segments[0].text, 'Здравствуйте, СВХ.');
    await page.reload();
    await waitText('Исправленный текст');
    assert.equal(await page.$eval('#save-edits', el => el.disabled), true);
    if (process.env.ASR_SCREENSHOT_DIR) {
      await mkdir(process.env.ASR_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: `${process.env.ASR_SCREENSHOT_DIR}/desktop.png`, fullPage: true });
    }
    await page.select('#recognition-select', '10');
    await waitText('Предыдущий результат');
    await page.select('#recognition-select', '11');
    await waitText('Исправленный текст');
    await edit('Несохранённый текст');
    forceConflict = true;
    await page.click('#save-edits');
    await page.waitForFunction(() => !document.querySelector('#reload-recognition').hidden);
    assert.equal(await page.$eval('#segments textarea', el => el.value), 'Несохранённый текст');
    await page.click('#reload-recognition');
    await waitText('Исправленный текст');
    forceConflict = false;
    await page.click('#reset-edits');
    await waitText('Здравствуйте, СВХ.');
    await page.click('#save-edits');
    await page.waitForFunction(() => document.querySelector('#save-edits').disabled);
    assert.deepEqual(runs.find(run => run.id === 11).corrections, {});
    await page.click('#transcribe');
    await waitText('Повторное распознавание');
    assert.equal(runs.filter(run => run.record_id === 1).length, 3);
    occupied = true;
    await page.click('#transcribe');
    await page.waitForFunction(() => document.querySelector('#message').textContent.includes('занята'));
    assert.equal(await page.$eval('#segments textarea', el => el.value), 'Повторное распознавание');
    await page.click('.record-item:nth-child(2)');
    await page.waitForFunction(() => !document.querySelector('#failed-state').hidden);
    assert.equal(await page.$eval('#state-badge', el => el.textContent), 'Ошибка');
    assert.equal(await page.$$eval('#segments textarea', els => els.length), 0);
    await page.click('.record-item:nth-child(3)');
    await page.waitForFunction(() => document.querySelector('#state-badge').textContent === 'Обрабатывается');
    finishPending = true;
    await waitText('Готово после ожидания');
    await page.waitForFunction(() => !document.querySelector('#transcribe').disabled);
    await page.setViewport({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.ASR_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.ASR_SCREENSHOT_DIR}/mobile.png`, fullPage: true });
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    await stop(frontend);
    await stop(fixture);
  }
});
