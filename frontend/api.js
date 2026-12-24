export class ApiError extends Error {
  constructor(message, status = 0, detail = {}) {
    super(message);
    this.status = status;
    this.recordId = positiveId(detail?.record_id);
    this.recognitionId = positiveId(detail?.recognition_id);
  }
}

function positiveId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function request(url, options = {}, fetcher = fetch) {
  let response;
  try {
    response = await fetcher(url, { cache: 'no-store', ...options });
  } catch {
    throw new ApiError('Связь с сервером прервалась. Проверь историю перед повторной отправкой.');
  }
  if (!response.ok) {
    let detail;
    try {
      const error = await response.json();
      detail = error.detail;
    } catch { /* Non-JSON error responses are not displayed as markup. */ }
    let message = typeof detail === 'string' ? detail : detail?.message;
    if (response.status === 429) message = 'Модель занята другой записью. Попробуй позже.';
    if (response.status === 409) message = 'Расшифровка уже изменилась. Скачай свои правки или загрузи актуальную версию.';
    if (response.status === 413) message = 'Размер записи превышает 50 МиБ.';
    if (response.status === 502) message = 'Сервер недоступен. Попробуй позже.';
    throw new ApiError(message || (response.status >= 500 ? 'Ошибка обработки на сервере.' : `Не удалось выполнить запрос (HTTP ${response.status}).`), response.status, detail);
  }
  return response;
}

async function json(url, options, fetcher) {
  const response = await request(url, options, fetcher);
  try { return await response.json(); }
  catch { throw new ApiError('Не удалось прочитать ответ сервера. Попробуй обновить запись.'); }
}

export async function transcribeFile(file, fetcher = fetch) {
  const body = new FormData();
  body.append('file', file);
  const response = await request('/api/transcriptions/recognize_audio', { method: 'POST', body }, fetcher);
  if (!(response.headers.get('content-type') || '').toLowerCase().startsWith('text/plain')) {
    throw new ApiError('Сервер вернул неожиданный тип ответа. Проверь историю записей.');
  }
  return {
    text: await response.text(),
    recordId: positiveId(response.headers.get('x-record-id')),
    recognitionId: positiveId(response.headers.get('x-recognition-id')),
  };
}

export const getRecords = (limit = 5, offset = 0, fetcher = fetch) => json(`/api/records?limit=${limit}&offset=${offset}`, {}, fetcher);
export const getRecord = (id, fetcher = fetch) => json(`/api/records/${id}`, {}, fetcher);
export const getRecognition = (id, fetcher = fetch) => json(`/api/recognitions/${id}`, {}, fetcher);
export const audioUrl = id => `/api/records/${id}/audio`;
export const saveCorrections = (id, updatedAt, edits, fetcher = fetch) => json(`/api/recognitions/${id}/corrections`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ expected_updated_at: updatedAt, edits }),
}, fetcher);

export async function getRecordFile(record, fetcher = fetch) {
  const response = await request(audioUrl(record.id), {}, fetcher);
  return new File([await response.blob()], record.filename, { type: 'audio/mpeg' });
}
