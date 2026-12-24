import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTranscript, serializeTranscript, validateFile, formatTime, fromRecognition, pendingEdits } from './transcript.js';
import { transcribeFile, saveCorrections, getRecords, getRecordFile, ApiError } from './api.js';

const source = 'Исходная запись: звонок.mp3\n\n=== e2e ===\n\n[0.40–6.25] Здравствуйте, СВХ.\n\n=== raw ===\n\n[0.40–6.25] здравствуйте свх\n';

test('Parses the real backend TXT contract, Cyrillic and CRLF', () => {
  const parsed = parseTranscript('\uFEFF' + source.replaceAll('\n', '\r\n'));
  assert.equal(parsed.e2e[0].text, 'Здравствуйте, СВХ.');
  assert.equal(parsed.raw[0].start, 0.4);
  assert.equal(parsed.raw[0].end, 6.25);
});
test('Edits remain separate from original and export both variants', () => {
  const parsed = parseTranscript(source);
  parsed.e2e[0].text = 'Изменённый\nтекст';
  const exported = serializeTranscript(parsed, 'звонок.mp3');
  assert.equal(parsed.e2e[0].original, 'Здравствуйте, СВХ.');
  assert.equal(parseTranscript(exported).e2e[0].text, 'Изменённый текст');
  assert.equal(parseTranscript(exported).raw[0].text, 'здравствуйте свх');
});
test('Empty speech result is valid, missing sections and broken timestamps are not', () => {
  assert.deepEqual(parseTranscript('=== e2e ===\n=== raw ==='), { e2e: [], raw: [] });
  for (const text of ['<html>Error</html>', '=== e2e ===', source.replace('0.40–6.25', '8.00–1.00'), source + 'unexpected']) {
    assert.throws(() => parseTranscript(text));
  }
});
test('Checks file extension, empty content, filename and matching backend size limit', () => {
  assert.equal(validateFile({ name: 'CALL.MP3', size: 123 }), null);
  assert.equal(validateFile({ name: 'call.mp3', size: 50 * 1024 * 1024 }), null);
  for (const file of [null, { name: 'a.wav', size: 1 }, { name: 'a.mp3', size: 0 }, { name: 'a.mp3', size: 50 * 1024 * 1024 + 1 }, { name: 'x'.repeat(252) + '.mp3', size: 1 }]) {
    assert.equal(typeof validateFile(file), 'string');
  }
});
test('Formats player and processing time', () => {
  assert.equal(formatTime(75.6), '01:15');
  assert.equal(formatTime(3601), '60:01');
  assert.equal(formatTime(NaN), '00:00');
});
test('Uploads multipart field file to the existing endpoint without setting its boundary', async () => {
  const file = new File(['fake audio'], 'call.mp3', { type: 'audio/mpeg' });
  const result = await transcribeFile(file, async (url, options) => {
    assert.equal(url, '/api/transcriptions/recognize_audio');
    assert.equal(options.method, 'POST');
    assert.equal(options.body.get('file').name, 'call.mp3');
    assert.equal(options.headers, undefined);
    return new Response(source, { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-record-id': '7', 'x-recognition-id': '8' } });
  });
  assert.deepEqual(result, { text: source, recordId: 7, recognitionId: 8 });
});
test('Handles occupied model, invalid upload, backend outage and unexpected response', async () => {
  const file = new File(['test'], 'call.mp3');
  for (const [status, pattern] of [[429, /занята/], [413, /50 МиБ/], [422, /Ошибка файла/], [500, /Ошибка файла/], [502, /Сервер недоступен/]]) {
    await assert.rejects(transcribeFile(file, async () => new Response(JSON.stringify({ detail: 'Ошибка файла' }), { status })), pattern);
  }
  await assert.rejects(transcribeFile(file, async () => { throw new Error('offline'); }), /Связь/);
  await assert.rejects(transcribeFile(file, async () => new Response('{}', { headers: { 'content-type': 'application/json' } })), /тип ответа/);
});

const completed = {
  status: 'completed', corrections: { e2e: { '9': '' } },
  result: { e2e: { segments: [{ id: 9, start: 0.4, end: 6.25, text: 'Оригинал' }] },
    raw: { segments: [{ start: 0.4, end: 6.25, text: 'оригинал' }] } },
};

test('Saved empty edits survive reopening; drafts use segment IDs, not array indices', () => {
  const transcript = fromRecognition(completed);
  assert.equal(transcript.e2e[0].text, '');
  assert.equal(transcript.e2e[0].original, 'Оригинал');
  assert.deepEqual(pendingEdits(transcript), []);
  transcript.e2e[0].text = 'Оригинал';
  assert.deepEqual(pendingEdits(transcript), [{ variant: 'e2e', segment_id: 9, text: 'Оригинал' }]);
  assert.match(serializeTranscript(transcript, 'call.mp3', { original: true }), /Оригинал/);
  assert.equal(completed.corrections.e2e['9'], '');
  assert.equal(fromRecognition({ status: 'failed', result: null }), null);
  assert.equal(transcript.raw[0].id, 0);
});

test('Correction request preserves timestamp precision and conflict payload', async () => {
  const timestamp = '2026-12-14T12:30:00.123456Z';
  const edits = [{ variant: 'raw', segment_id: 0, text: '' }];
  await saveCorrections(8, timestamp, edits, async (url, options) => {
    assert.equal(url, '/api/recognitions/8/corrections');
    assert.equal(options.method, 'PATCH');
    assert.deepEqual(JSON.parse(options.body), { expected_updated_at: timestamp, edits });
    return Response.json(completed);
  });
  await assert.rejects(saveCorrections(8, timestamp, edits, async () => Response.json({ detail: 'stale' }, { status: 409 })), error => error instanceof ApiError && error.status === 409);
});

test('Model errors retain saved IDs; history pagination and saved audio use the new API', async () => {
  const file = new File(['test'], 'call.mp3');
  await assert.rejects(transcribeFile(file, async () => Response.json({ detail: { message: 'Не удалось распознать', record_id: 7, recognition_id: 8 } }, { status: 500 })), error => error.recordId === 7 && error.recognitionId === 8);
  await getRecords(5, 10, async url => { assert.equal(url, '/api/records?limit=5&offset=10'); return Response.json({ items: [] }); });
  const audio = await getRecordFile({ id: 7, filename: 'call.mp3' }, async url => {
    assert.equal(url, '/api/records/7/audio');
    return new Response('fixture', { headers: { 'content-type': 'audio/mpeg' } });
  });
  assert.equal(audio.name, 'call.mp3');
  assert.equal(await audio.text(), 'fixture');
});
