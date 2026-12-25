import type { AppCtx } from '../app/actions';
import { exportSong, exportStems, ExportCancelled, type ExportFormat, type ExportProgress, type ExportSettings } from '../audio/export/encode';
import { el } from './dom';
import { showDialog } from './dialog';
import { playClicker } from '../audio/clicker';

const FORMATS: Array<{ value: ExportFormat; label: string; hint: string }> = [
  { value: 'wav', label: 'WAV', hint: 'Lossless PCM/float - universal, large files' },
  { value: 'flac', label: 'FLAC', hint: 'Lossless compressed - 40–60% smaller than WAV' },
  { value: 'mp3', label: 'MP3', hint: 'Lossy, 128–320 kbps - plays everywhere' },
  { value: 'ogg', label: 'OGG/Opus', hint: 'Lossy Opus - WebM fallback where Ogg is unsupported; records in real time' },
];

function select(label: string, options: Array<{ value: string; label: string }>, value: string): { row: HTMLElement; input: HTMLSelectElement } {
  const input = el('select', { className: 'dialog-input' });
  for (const option of options) {
    const node = document.createElement('option');
    node.value = option.value;
    node.textContent = option.label;
    input.append(node);
  }
  input.value = value;
  const row = el('label', { className: 'dialog-field' }, [el('span', { className: 'dialog-label', text: label }), input]);
  return { row, input };
}

/**
 * Export dialog: format, depth, sample rate, MP3 bitrate, normalisation and
 * filename, with a progress bar and cancel. WAV/FLAC/MP3 encode offline with
 * real progress; OGG/Opus must be recorded through MediaRecorder, which runs in
 * real time and says so.
 */
export function openExportDialog(ctx: AppCtx): void {
  const project = ctx.store.project;
  const nameInput = el('input', { className: 'dialog-input', attrs: { type: 'text', spellcheck: 'false' } });
  nameInput.value = (project.name || 'dawpup').replace(/\s+/g, '-');
  const nameRow = el('label', { className: 'dialog-field' }, [
    el('span', { className: 'dialog-label', text: 'File name' }),
    nameInput,
  ]);

  const saved = ctx.store.settings;
  const format = select('Format', FORMATS.map((entry) => ({ value: entry.value, label: `${entry.label} - ${entry.hint}` })), saved.exportFormat);
  const depth = select('Bit depth', [
    { value: '16', label: '16-bit' },
    { value: '24', label: '24-bit' },
    { value: '32', label: '32-bit float (WAV)' },
  ], String(saved.exportBitDepth));
  const rateOptions = [
    { value: String(ctx.engine.sampleRate || 48000), label: `${Math.round((ctx.engine.sampleRate || 48000) / 1000)} kHz (engine)` },
    { value: '44100', label: '44.1 kHz' },
    { value: '48000', label: '48 kHz' },
    { value: '96000', label: '96 kHz' },
  ];
  if (!rateOptions.some((option) => option.value === String(saved.exportSampleRate))) {
    rateOptions.push({ value: String(saved.exportSampleRate), label: `${Math.round(saved.exportSampleRate / 1000)} kHz (saved)` });
  }
  const rate = select('Sample rate', rateOptions, String(saved.exportSampleRate));
  const bitrate = select('MP3 bitrate', [
    { value: '128', label: '128 kbps' },
    { value: '192', label: '192 kbps' },
    { value: '256', label: '256 kbps' },
    { value: '320', label: '320 kbps' },
  ], String(saved.exportKbps));
  const normalizeRow = el('label', { className: 'dialog-check' });
  const normalize = el('input', { attrs: { type: 'checkbox' } }) as HTMLInputElement;
  normalize.checked = saved.exportNormalize;
  normalizeRow.append(normalize, el('span', { text: 'Normalise peak to −0.5 dBFS' }));

  const note = el('div', { className: 'dialog-note' });
  const progress = el('div', { className: 'export-progress' });
  const bar = el('div', { className: 'export-bar' });
  const barFill = el('i');
  bar.append(barFill);
  const status = el('div', { className: 'export-status', text: 'Ready' });
  const time = el('div', { className: 'export-time', text: '' });
  progress.append(bar, status, time);

  const cancel = el('button', { className: 'btn', text: 'Cancel', type: 'button' });
  const start = el('button', { className: 'btn primary', text: 'Export', type: 'button' });
  let task: ReturnType<typeof exportSong> | null = null;
  let startedAt = 0;
  let timer: number | null = null;

  const syncControls = (): void => {
    const isOgg = format.input.value === 'ogg';
    const isWavLike = format.input.value === 'wav' || format.input.value === 'flac';
    depth.input.disabled = isOgg;
    if (isOgg) depth.input.value = '16';
    if (format.input.value === 'flac' && depth.input.value === '32') depth.input.value = '24';
    bitrate.input.disabled = format.input.value !== 'mp3';
    depth.input.parentElement?.classList.toggle('is-disabled', !isWavLike);
    bitrate.input.parentElement?.classList.toggle('is-disabled', format.input.value !== 'mp3');
    note.textContent = isOgg ? 'Ogg/Opus: real-time encode - keep this tab visible.' : '';
  };
  format.input.addEventListener('change', syncControls);
  syncControls();

  const updateProgress = (value: number | null): void => {
    barFill.style.width = value === null ? '35%' : `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
    bar.classList.toggle('is-indeterminate', value === null);
    if (startedAt > 0) time.textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)} s`;
  };

  const buildSettings = (): ExportSettings => ({
    format: format.input.value as ExportFormat,
    bitDepth: Number(depth.input.value) as 16 | 24 | 32,
    sampleRate: Number(rate.input.value),
    mp3Kbps: Number(bitrate.input.value),
    normalize: normalize.checked,
    filename: nameInput.value,
  });
  const downloadBlob = (blob: Blob, filename: string): void => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  const stemsBtn = el('button', { className: 'btn', text: 'Stems (.zip)', type: 'button' });
  stemsBtn.title = 'One WAV per mixer track plus a mixdown, packed into a ZIP';
  let currentValue: number | null = 0;
  let stemsRunning = false;
  let stemsCancelled = false;
  const report = (event: ExportProgress): void => {
    currentValue = event.value;
    updateProgress(event.value);
    status.textContent = event.message;
  };

  const finish = (): void => {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    start.disabled = false;
    start.textContent = 'Export';
    stemsBtn.disabled = false;
    cancel.textContent = 'Cancel';
    task = null;
    stemsRunning = false;
  };

  cancel.addEventListener('click', () => {
    if (stemsRunning) {
      stemsCancelled = true;
      status.textContent = 'Cancelling…';
      return;
    }
    if (task) {
      task.cancel();
      status.textContent = 'Cancelling…';
      return;
    }
    close();
  });

  start.addEventListener('click', async () => {
    if (task || stemsRunning) return;
    const settings = buildSettings();
    ctx.store.updateSettings({
      exportFormat: settings.format,
      exportBitDepth: settings.bitDepth,
      exportSampleRate: settings.sampleRate,
      exportKbps: settings.mp3Kbps,
      exportNormalize: settings.normalize,
    });
    start.disabled = true;
    stemsBtn.disabled = true;
    start.textContent = 'Exporting…';
    cancel.textContent = 'Cancel export';
    startedAt = performance.now();
    currentValue = 0;
    updateProgress(0);
    timer = window.setInterval(() => updateProgress(currentValue), 120);
    task = exportSong(ctx.engine, ctx.store.project, settings, report);
    try {
      const result = await task.promise;
      status.textContent = `${result.filename} ready - ${(result.blob.size / 1048576).toFixed(1)} MB`;
      updateProgress(1);
      downloadBlob(result.blob, result.filename);
      ctx.toast(`Exported ${result.filename}`);
      playClicker(ctx.engine);
      finish();
    } catch (error) {
      if (error instanceof ExportCancelled) {
        status.textContent = 'Export cancelled';
        updateProgress(0);
      } else {
        status.textContent = `Export failed: ${error instanceof Error ? error.message : String(error)}`;
        ctx.toast(`Export failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      finish();
    }
  });

  stemsBtn.addEventListener('click', async () => {
    if (task || stemsRunning) return;
    const settings = buildSettings();
    ctx.store.updateSettings({
      exportFormat: settings.format,
      exportBitDepth: settings.bitDepth,
      exportSampleRate: settings.sampleRate,
      exportKbps: settings.mp3Kbps,
      exportNormalize: settings.normalize,
    });
    stemsRunning = true;
    stemsCancelled = false;
    start.disabled = true;
    stemsBtn.disabled = true;
    start.textContent = 'Export';
    cancel.textContent = 'Cancel export';
    startedAt = performance.now();
    currentValue = 0;
    updateProgress(0);
    timer = window.setInterval(() => updateProgress(currentValue), 120);
    try {
      const result = await exportStems(ctx.engine, ctx.store.project, settings, report, () => stemsCancelled);
      status.textContent = `${result.filename} ready - ${result.stems} WAV files, ${(result.blob.size / 1048576).toFixed(1)} MB`;
      updateProgress(1);
      downloadBlob(result.blob, result.filename);
      ctx.toast(`Exported ${result.stems} stems`);
      playClicker(ctx.engine);
    } catch (error) {
      if (error instanceof ExportCancelled) {
        status.textContent = 'Stem export cancelled';
        updateProgress(0);
      } else {
        status.textContent = `Stem export failed: ${error instanceof Error ? error.message : String(error)}`;
        ctx.toast(`Stem export failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      finish();
    }
  });

  const dialog = showDialog('Export audio', [nameRow, format.row, depth.row, rate.row, bitrate.row, normalizeRow, note, progress], [cancel, stemsBtn, start], () => {
    stemsCancelled = true;
    task?.cancel();
    if (timer !== null) window.clearInterval(timer);
    timer = null;
  });
  dialog.backdrop.querySelector('.dialog')?.classList.add('dialog-wide');
  const close = (): void => dialog.close();
}
