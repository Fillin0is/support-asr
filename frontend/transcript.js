export const VARIANTS = ['e2e', 'raw'];

/** Keep model text, saved corrections and the current draft distinct. */
export function fromRecognition(recognition) {
  if (recognition.status !== 'completed' || !recognition.result) return null;
  const result = {};
  for (const variant of VARIANTS) {
    const segments = recognition.result[variant]?.segments;
    if (!Array.isArray(segments)) throw new Error('В результате отсутствуют сегменты расшифровки.');
    const ids = new Set();
    result[variant] = segments.map((segment, index) => {
      const id = segment.id ?? index;
      if (!Number.isInteger(id) || id < 0 || ids.has(id) || typeof segment.text !== 'string'
          || !Number.isFinite(segment.start) || !Number.isFinite(segment.end) || segment.start < 0 || segment.end < segment.start) {
        throw new Error('Не удалось прочитать сегменты расшифровки.');
      }
      ids.add(id);
      const corrections = recognition.corrections?.[variant] || {};
      const text = Object.hasOwn(corrections, String(id)) ? corrections[String(id)] : segment.text;
      if (typeof text !== 'string') throw new Error('Не удалось прочитать сохранённые правки.');
      return { id, start: segment.start, end: segment.end, original: segment.text, saved: text, text };
    });
  }
  return result;
}

export function pendingEdits(transcript) {
  return transcript ? VARIANTS.flatMap(variant => transcript[variant]
    .filter(segment => segment.text !== segment.saved)
    .map(segment => ({ variant, segment_id: segment.id, text: segment.text }))) : [];
}

/** Parse only the TXT contract currently emitted by the backend. */
export function parseTranscript(source) {
  const result = { e2e: [], raw: [] };
  const seen = new Set();
  let current = null;
  for (const line of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const section = line.trim().match(/^===\s*(e2e|raw)\s*===$/);
    if (section) {
      current = section[1];
      if (seen.has(current)) throw new Error('Повторяющаяся секция в ответе сервера.');
      seen.add(current);
      continue;
    }
    if (!line.trim()) continue;
    if (!current && line.startsWith('Исходная запись:')) continue;
    const match = line.match(/^\[(\d+(?:\.\d+)?)\s*[–—-]\s*(\d+(?:\.\d+)?)\]\s?(.*)$/);
    if (!current || !match) {
      throw new Error('Формат TXT отличается от ожидаемого. Исходный ответ доступен для скачивания.');
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      throw new Error('В ответе сервера некорректные таймкоды.');
    }
    result[current].push({ id: result[current].length, start, end, original: match[3], saved: match[3], text: match[3] });
  }
  if (!VARIANTS.every(key => seen.has(key))) {
    throw new Error('В ответе отсутствуют секции e2e или raw. Исходный ответ доступен для скачивания.');
  }
  return result;
}

export function serializeTranscript(transcript, filename, { original = false } = {}) {
  const lines = [`Исходная запись: ${filename}`, ''];
  for (const variant of VARIANTS) {
    lines.push(`=== ${variant} ===`, '');
    for (const segment of transcript[variant]) {
      // One segment stays on one line, preserving the existing TXT contract.
      const text = (original ? segment.original : segment.text).replace(/\r?\n/g, ' ');
      lines.push(`[${segment.start.toFixed(2)}–${segment.end.toFixed(2)}] ${text}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function validateFile(file) {
  if (!file || !/\.mp3$/i.test(file.name)) return 'Выбери аудиозапись в формате MP3.';
  if (!file.size) return 'Файл пустой. Выбери другую запись.';
  if (file.size > 50 * 1024 * 1024) return 'Размер записи превышает 50 МиБ.';
  if (file.name.length > 255) return 'Имя файла превышает 255 символов.';
  return null;
}
