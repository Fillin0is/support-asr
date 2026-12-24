import { parseTranscript, fromRecognition, pendingEdits, serializeTranscript, validateFile, formatTime, VARIANTS } from './transcript.js';
import { transcribeFile, getRecords, getRecord, getRecognition, saveCorrections, audioUrl, getRecordFile } from './api.js';

const $ = id => document.getElementById(id);
const state = {
  file: null, url: null, blobUrl: null, record: null, recognition: null,
  transcript: null, rawText: '', variant: 'e2e', busy: false, saving: false,
  loading: false, rows: [], active: -1, conflict: false, fallbackId: null,
  history: [], offset: 0, total: 0, historyLoading: false, operationError: false,
};
const player = $('player');
const PAGE_SIZE = 5;
const statuses = { completed: 'Готово', processing: 'Обрабатывается', failed: 'Ошибка' };
let historyTicket = 0;
let timer;
const locked = () => state.busy || state.saving || state.loading;
const dirty = () => pendingEdits(state.transcript).length;
const changedCount = () => state.transcript ? VARIANTS.flatMap(key => state.transcript[key]).filter(item => item.text !== item.original).length : 0;
const filename = () => state.record?.filename || state.file?.name || 'recording.mp3';
const dateLabel = value => new Date(value).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const allowLeave = () => !dirty() || window.confirm('Есть несохранённые правки. Перейти без сохранения?');

function showMessage(text = '') {
  $('message').textContent = text;
  $('message').hidden = !text;
}

function updateControls() {
  const unavailable = locked();
  const processing = state.recognition?.status === 'processing';
  const editable = Boolean(state.recognition?.status === 'completed' && state.transcript);
  $('transcribe').disabled = unavailable || processing || !(state.file || state.record);
  $('transcribe-label').textContent = state.busy ? 'Распознаём…' : state.record || state.rawText ? 'Распознать повторно' : 'Распознать запись';
  $('audio-file').disabled = unavailable;
  $('dropzone').setAttribute('aria-disabled', String(unavailable));
  $('remove-file').disabled = unavailable;
  $('download-original').disabled = !state.rawText || unavailable;
  $('download-edited').disabled = !state.transcript || unavailable;
  $('reset-edits').disabled = !editable || !changedCount() || unavailable;
  $('save-edits').disabled = !editable || !dirty() || unavailable || state.conflict;
  $('save-edits').textContent = state.saving ? 'Сохраняем…' : 'Сохранить правки';
  $('edit-count').textContent = state.saving ? 'Сохранение…' : dirty() ? `Не сохранено: ${dirty()}` : changedCount() ? 'Правки сохранены' : 'Без правок';
  $('edit-count').classList.toggle('unsaved', Boolean(dirty()));
  $('reload-recognition').hidden = !state.conflict && !state.fallbackId;
  $('reload-recognition').disabled = unavailable;
  $('recognition-select').disabled = unavailable;
  $('history-refresh').disabled = state.historyLoading;
  $('history-prev').disabled = unavailable || state.historyLoading || state.offset === 0;
  $('history-next').disabled = unavailable || state.historyLoading || state.offset + PAGE_SIZE >= state.total;
  for (const button of $('record-list').querySelectorAll('button')) button.disabled = unavailable;
  for (const textarea of $('segments').querySelectorAll('textarea')) textarea.disabled = unavailable || !editable;
  for (const button of $('segments').querySelectorAll('.segment-reset')) button.disabled = unavailable || !editable;
  let label = 'Ожидание записи', kind = '';
  if (state.busy || processing) { label = state.busy ? 'Распознавание' : 'Обрабатывается'; kind = 'busy'; }
  else if (state.loading) label = 'Загрузка…';
  else if (state.operationError || state.recognition?.status === 'failed') { label = 'Ошибка'; kind = 'error'; }
  else if (state.transcript) { label = 'Готово'; kind = 'ready'; }
  else if (state.file || state.record) label = 'Готово к обработке';
  $('state-badge').textContent = label;
  $('state-badge').className = `badge ${kind}`;
}

function resizeTextarea(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.max(48, textarea.scrollHeight)}px`;
}

function markActive() {
  const list = state.transcript?.[state.variant] || [];
  const index = list.findIndex(item => player.currentTime >= item.start && player.currentTime < item.end);
  if (index === state.active) return;
  if (state.rows[state.active]) {
    state.rows[state.active].classList.remove('active');
    state.rows[state.active].querySelector('.seek-button').removeAttribute('aria-current');
  }
  if (state.rows[index]) {
    state.rows[index].classList.add('active');
    state.rows[index].querySelector('.seek-button').setAttribute('aria-current', 'true');
  }
  state.active = index;
}

function seekTo(time, play = false) {
  if (!state.url || player.readyState < 1) return;
  player.currentTime = Math.min(Math.max(time, 0), Number.isFinite(player.duration) ? player.duration : time);
  if (play) player.play().catch(() => { $('announcement').textContent = 'Нажми воспроизведение в плеере.'; });
}

function renderSegments() {
  $('segments').replaceChildren();
  state.rows = [];
  state.active = -1;
  const processing = state.busy || state.recognition?.status === 'processing';
  const list = state.transcript?.[state.variant] || [];
  $('segment-count').textContent = state.transcript ? `${list.length} сегментов` : '';
  $('empty-state').hidden = Boolean(state.transcript || state.recognition) || processing || state.loading;
  $('loading-state').hidden = !state.loading;
  $('processing-state').hidden = !processing || state.loading;
  $('failed-state').hidden = state.recognition?.status !== 'failed' || processing || state.loading;
  $('no-speech').hidden = !state.transcript || processing || state.loading || list.length !== 0;
  $('transcript-content').setAttribute('aria-labelledby', `tab-${state.variant}`);
  for (const variant of VARIANTS) {
    const selected = variant === state.variant;
    $(`tab-${variant}`).setAttribute('aria-selected', String(selected));
    $(`tab-${variant}`).tabIndex = selected ? 0 : -1;
  }
  if (processing || state.loading) return;
  const fragment = document.createDocumentFragment();
  for (const [index, segment] of list.entries()) {
    const row = document.createElement('article');
    row.className = 'segment';
    const time = document.createElement('div');
    time.className = 'segment-time';
    const seek = document.createElement('button');
    seek.type = 'button';
    seek.className = 'seek-button';
    seek.textContent = formatTime(segment.start);
    seek.title = `Начало: ${segment.start.toFixed(2)} сек`;
    seek.setAttribute('aria-label', `Воспроизвести сегмент ${index + 1} с ${formatTime(segment.start)}`);
    seek.addEventListener('click', () => seekTo(segment.start, true));
    const end = document.createElement('span');
    end.className = 'segment-end';
    end.textContent = `до ${formatTime(segment.end)}`;
    time.append(seek, end);
    const editor = document.createElement('div');
    editor.className = 'segment-editor';
    const textarea = document.createElement('textarea');
    textarea.value = segment.text;
    textarea.rows = 2;
    textarea.maxLength = 20000;
    textarea.setAttribute('aria-label', `Текст сегмента ${index + 1}, ${formatTime(segment.start)}`);
    textarea.spellcheck = true;
    const tools = document.createElement('div');
    tools.className = 'segment-tools';
    const tag = document.createElement('span');
    tag.className = 'segment-tag';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'segment-reset';
    reset.textContent = 'Вернуть исходный текст';
    const updateRow = () => {
      const edited = segment.text !== segment.original;
      row.classList.toggle('edited', edited);
      tag.textContent = segment.text !== segment.saved ? 'Не сохранено' : edited ? 'Отредактировано' : `Сегмент ${String(index + 1).padStart(2, '0')}`;
      reset.hidden = !edited;
    };
    textarea.addEventListener('input', () => {
      segment.text = textarea.value;
      resizeTextarea(textarea);
      updateRow();
      updateControls();
    });
    reset.addEventListener('click', () => {
      segment.text = segment.original;
      textarea.value = segment.text;
      resizeTextarea(textarea);
      updateRow();
      updateControls();
    });
    updateRow();
    tools.append(tag, reset);
    editor.append(textarea, tools);
    row.append(time, editor);
    fragment.append(row);
    state.rows.push(row);
  }
  $('segments').append(fragment);
  for (const textarea of $('segments').querySelectorAll('textarea')) resizeTextarea(textarea);
  markActive();
}

function setAudio(url, blobUrl = null) {
  if (url === state.url && !player.error) return;
  player.pause();
  if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
  state.url = url;
  state.blobUrl = blobUrl;
  if (url) player.src = url;
  else player.removeAttribute('src');
  player.load();
  $('audio-error').hidden = true;
  $('playback-time').textContent = '00:00';
  $('duration-label').textContent = url ? 'Загрузка…' : 'Нет записи';
  $('rewind').disabled = true;
  $('forward').disabled = true;
}

function renderFile() {
  const source = state.record || state.file;
  $('file-info').hidden = !source;
  $('filename').textContent = filename();
  const size = state.record?.size_bytes ?? state.file?.size ?? 0;
  $('filesize').textContent = `${(size / 1024 / 1024).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} МиБ · MP3`;
  $('selected-record').textContent = source ? filename() : '';
}

function renderRuns() {
  $('recognition-picker').hidden = !state.record?.recognitions?.length;
  $('recognition-select').replaceChildren();
  for (const run of state.record?.recognitions || []) {
    const option = document.createElement('option');
    option.value = run.id;
    option.textContent = `${dateLabel(run.created_at)} · ${statuses[run.status] || run.status} · №${run.id}`;
    option.selected = run.id === state.recognition?.id;
    $('recognition-select').append(option);
  }
}

function rememberSelection() {
  const url = new URL(location.href);
  url.searchParams.delete('record');
  url.searchParams.delete('recognition');
  if (state.record) url.searchParams.set('record', state.record.id);
  if (state.recognition) url.searchParams.set('recognition', state.recognition.id);
  history.replaceState(null, '', url);
}

function applyRecognition(run) {
  const transcript = run ? fromRecognition(run) : null;
  state.recognition = run;
  state.transcript = transcript;
  state.rawText = transcript ? serializeTranscript(transcript, filename(), { original: true }) : '';
  state.conflict = false;
  state.fallbackId = null;
  state.operationError = false;
  showMessage(run?.status === 'failed' ? run.error_message || 'Не удалось распознать запись.' : '');
  renderRuns();
  rememberSelection();
}

async function openRecord(id, runId = null, { skipGuard = false } = {}) {
  if (!skipGuard && (locked() || !allowLeave())) { renderRuns(); return false; }
  state.loading = true;
  renderSegments();
  updateControls();
  try {
    const record = await getRecord(id);
    const selected = record.recognitions.find(run => run.id === runId) || record.recognitions[0];
    const run = selected ? await getRecognition(selected.id) : null;
    if (run && run.record_id !== record.id) throw new Error('Результат относится к другой записи.');
    if (run) fromRecognition(run); // Validate before replacing the current draft.
    state.record = record;
    state.file = null;
    state.variant = 'e2e';
    setAudio(audioUrl(record.id));
    applyRecognition(run);
    renderFile();
    renderHistory();
    return true;
  } catch (error) {
    showMessage(error.message);
    state.operationError = true;
    renderRuns();
    return false;
  } finally {
    state.loading = false;
    renderSegments();
    updateControls();
  }
}

function renderHistory() {
  $('record-list').replaceChildren();
  for (const record of state.history) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'record-item';
    button.setAttribute('aria-current', String(record.id === state.record?.id));
    const name = document.createElement('strong');
    name.textContent = record.filename;
    const meta = document.createElement('span');
    meta.className = 'record-meta';
    meta.textContent = `${dateLabel(record.created_at)} · ${formatTime(record.duration_seconds)}`;
    const status = document.createElement('span');
    status.className = `record-status ${record.latest_status || ''}`;
    status.textContent = statuses[record.latest_status] || 'Без распознавания';
    button.append(name, meta, status);
    button.addEventListener('click', () => openRecord(record.id));
    $('record-list').append(button);
  }
  $('history-empty').hidden = state.history.length > 0;
  $('history-empty').textContent = state.historyLoading ? 'Загрузка…' : 'Записей пока нет';
  $('history-pagination').hidden = state.total <= PAGE_SIZE;
  $('history-page').textContent = state.total ? `${state.offset + 1}–${Math.min(state.offset + PAGE_SIZE, state.total)} из ${state.total}` : '';
  updateControls();
}

async function refreshHistory(offset = state.offset) {
  const ticket = ++historyTicket;
  state.historyLoading = true;
  $('history-error').hidden = true;
  renderHistory();
  try {
    const page = await getRecords(PAGE_SIZE, offset);
    if (ticket !== historyTicket) return;
    if (offset && offset >= page.total) return refreshHistory(Math.max(0, Math.floor((page.total - 1) / PAGE_SIZE) * PAGE_SIZE));
    state.history = page.items;
    state.total = page.total;
    state.offset = offset;
  } catch (error) {
    if (ticket !== historyTicket) return;
    $('history-error').textContent = error.message;
    $('history-error').hidden = false;
  } finally {
    if (ticket === historyTicket) { state.historyLoading = false; renderHistory(); }
  }
}

function acceptFile(file) {
  if (locked()) return;
  const error = validateFile(file);
  if (error) { showMessage(error); return; }
  if (!allowLeave()) return;
  state.file = file;
  state.record = null;
  state.recognition = null;
  state.transcript = null;
  state.rawText = '';
  state.variant = 'e2e';
  state.operationError = false;
  state.conflict = false;
  state.fallbackId = null;
  const url = URL.createObjectURL(file);
  setAudio(url, url);
  showMessage();
  renderFile();
  renderRuns();
  renderHistory();
  renderSegments();
  updateControls();
  rememberSelection();
}

function download(content, name) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$('audio-file').addEventListener('change', event => {
  const file = event.target.files[0];
  if (file) acceptFile(file);
  event.target.value = '';
});
$('dropzone').addEventListener('keydown', event => {
  if ((event.key === 'Enter' || event.key === ' ') && !locked()) { event.preventDefault(); $('audio-file').click(); }
});
for (const name of ['dragenter', 'dragover']) $('dropzone').addEventListener(name, event => {
  event.preventDefault();
  if (!locked()) $('dropzone').classList.add('dragover');
});
for (const name of ['dragleave', 'drop']) $('dropzone').addEventListener(name, event => {
  event.preventDefault();
  $('dropzone').classList.remove('dragover');
  if (name === 'drop' && !locked()) {
    if (event.dataTransfer.files.length !== 1) { showMessage('Выбери одну запись за раз.'); return; }
    acceptFile(event.dataTransfer.files[0]);
  }
});
window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());

$('remove-file').addEventListener('click', () => {
  if (locked() || !allowLeave()) return;
  Object.assign(state, { file: null, record: null, recognition: null, transcript: null, rawText: '', conflict: false, fallbackId: null, operationError: false });
  setAudio(null);
  showMessage();
  renderFile();
  renderRuns();
  renderHistory();
  renderSegments();
  updateControls();
  rememberSelection();
});

$('transcribe').addEventListener('click', async () => {
  if (locked() || !(state.file || state.record) || !allowLeave()) return;
  state.busy = true;
  state.operationError = false;
  showMessage();
  const started = Date.now();
  const tick = () => { $('elapsed').textContent = formatTime((Date.now() - started) / 1000); };
  tick();
  timer = setInterval(tick, 1000);
  renderSegments();
  updateControls();
  try {
    const file = state.file || await getRecordFile(state.record);
    const response = await transcribeFile(file);
    const opened = response.recordId && response.recognitionId && await openRecord(response.recordId, response.recognitionId, { skipGuard: true });
    if (!opened) {
      // Keep the delivered TXT available even if a subsequent history read fails.
      state.rawText = response.text;
      state.transcript = null;
      state.recognition = null;
      state.fallbackId = response.recordId;
      try { state.transcript = parseTranscript(response.text); } catch { /* Original TXT can still be downloaded. */ }
      showMessage('Результат получен, но не удалось открыть его в истории. Скачай TXT или попробуй открыть результат ещё раз.');
    }
    $('announcement').textContent = 'Распознавание завершено.';
  } catch (error) {
    if (error.recordId) await openRecord(error.recordId, error.recognitionId, { skipGuard: true });
    state.operationError = true;
    showMessage(error.message || 'Не удалось распознать запись.');
  } finally {
    clearInterval(timer);
    state.busy = false;
    renderSegments();
    updateControls();
    await refreshHistory(0);
  }
});

$('save-edits').addEventListener('click', async () => {
  if (locked() || !state.recognition || !dirty() || state.conflict) return;
  const edits = pendingEdits(state.transcript);
  if (edits.length > 2000) { showMessage('Сохрани не больше 2000 сегментов за один раз.'); return; }
  state.saving = true;
  showMessage();
  updateControls();
  try {
    // Pass the original timestamp string: Date would discard microseconds.
    const run = await saveCorrections(state.recognition.id, state.recognition.updated_at, edits);
    applyRecognition(run);
    $('announcement').textContent = 'Правки сохранены.';
    renderSegments();
  } catch (error) {
    state.conflict = error.status === 409;
    showMessage(error.message);
  } finally { state.saving = false; updateControls(); }
});
$('reload-recognition').addEventListener('click', () => {
  const id = state.fallbackId || state.record?.id;
  if (id) openRecord(id, state.recognition?.id);
});
$('recognition-select').addEventListener('change', event => openRecord(state.record.id, Number(event.target.value)));
$('history-refresh').addEventListener('click', () => refreshHistory());
$('history-prev').addEventListener('click', () => refreshHistory(Math.max(0, state.offset - PAGE_SIZE)));
$('history-next').addEventListener('click', () => refreshHistory(state.offset + PAGE_SIZE));

for (const variant of VARIANTS) {
  const tab = $(`tab-${variant}`);
  tab.addEventListener('click', () => { state.variant = variant; renderSegments(); updateControls(); });
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'e2e' : event.key === 'End' ? 'raw' : variant === 'e2e' ? 'raw' : 'e2e';
    $(`tab-${next}`).click();
    $(`tab-${next}`).focus();
  });
}
player.addEventListener('loadedmetadata', () => {
  $('duration-label').textContent = Number.isFinite(player.duration) ? formatTime(player.duration) : 'MP3';
  $('rewind').disabled = false;
  $('forward').disabled = false;
});
player.addEventListener('timeupdate', () => { $('playback-time').textContent = formatTime(player.currentTime); markActive(); });
player.addEventListener('error', () => {
  if (!state.url) return;
  $('duration-label').textContent = 'Ошибка плеера';
  $('audio-error').textContent = 'Не удалось загрузить аудио. Проверь доступность записи и попробуй открыть её снова.';
  $('audio-error').hidden = false;
});
$('rewind').addEventListener('click', () => seekTo(player.currentTime - 5));
$('forward').addEventListener('click', () => seekTo(player.currentTime + 5));
$('download-original').addEventListener('click', () => {
  if (state.rawText) download(state.rawText, `${filename().replace(/\.mp3$/i, '')}_original.txt`);
});
$('download-edited').addEventListener('click', () => {
  if (state.transcript) download(serializeTranscript(state.transcript, filename()), `${filename().replace(/\.mp3$/i, '')}_transcript.txt`);
});
$('reset-edits').addEventListener('click', () => {
  if (locked() || !state.transcript || !confirm('Вернуть исходный текст во всех сегментах? Для сохранения сброса нажми «Сохранить правки».')) return;
  for (const key of VARIANTS) for (const segment of state.transcript[key]) segment.text = segment.original;
  renderSegments();
  updateControls();
});
window.addEventListener('beforeunload', event => {
  if (dirty() || state.busy || state.saving) { event.preventDefault(); event.returnValue = ''; }
});
window.addEventListener('resize', () => { for (const textarea of $('segments').querySelectorAll('textarea')) resizeTextarea(textarea); });

setInterval(async () => {
  if (document.hidden) return;
  if ((state.busy || state.history.some(record => record.latest_status === 'processing')) && !state.historyLoading) refreshHistory();
  if (locked() || state.recognition?.status !== 'processing') return;
  const id = state.recognition.id;
  $('elapsed').textContent = formatTime((Date.now() - new Date(state.recognition.created_at).getTime()) / 1000);
  try {
    const run = await getRecognition(id);
    if (locked() || state.recognition?.id !== id || state.recognition.status !== 'processing') return;
    if (run.status !== 'processing') {
      await openRecord(run.record_id, run.id);
      refreshHistory();
    }
  } catch (error) { showMessage(error.message); }
}, 5000);

updateControls();
refreshHistory();
const initial = new URL(location.href).searchParams;
const initialRecord = Number(initial.get('record'));
if (Number.isSafeInteger(initialRecord) && initialRecord > 0) openRecord(initialRecord, Number(initial.get('recognition')) || null);
