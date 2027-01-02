import { renderSynthChannel, type SynthRenderJob } from './synthRenderer';
import { renderSamplerChannel, type SamplerRenderJob } from './samplerRenderer';

export interface SynthStem {
  left: Float32Array;
  right: Float32Array;
  /** Sample rate of the stem buffer (sampler stems use the sample's native rate). */
  sampleRate: number;
}

type StemJob = SynthRenderJob | SamplerRenderJob;

interface WorkerResult {
  type: 'result';
  jobId: number;
  channelId: number;
  ok: boolean;
  shared?: boolean;
  sampleRate?: number;
  left?: Float32Array;
  right?: Float32Array;
  error?: string;
}

interface WorkerRequest {
  type: 'render';
  jobId: number;
  kind: 'synth' | 'sampler';
  job: StemJob;
}

function outputFrames(kind: 'synth' | 'sampler', job: StemJob): number {
  if (kind === 'synth') return (job as SynthRenderJob).totalFrames;
  const sampler = job as SamplerRenderJob;
  const sampleRate = sampler.buffers[0]?.sampleRate ?? sampler.contextSampleRate;
  return Math.max(1, Math.ceil((sampler.totalFrames / sampler.contextSampleRate) * sampleRate));
}

function mainThreadStems(kind: 'synth' | 'sampler', jobs: StemJob[], into: Map<number, SynthStem>): void {
  for (const job of jobs) {
    if (into.has(job.channelId)) continue;
    try {
      if (kind === 'synth') {
        const result = renderSynthChannel({ ...(job as SynthRenderJob), shared: undefined });
        into.set(result.channelId, {
          left: result.left,
          right: result.right,
          sampleRate: (job as SynthRenderJob).sampleRate,
        });
      } else {
        const result = renderSamplerChannel({ ...(job as SamplerRenderJob), shared: undefined });
        into.set(result.channelId, { left: result.left, right: result.right, sampleRate: result.sampleRate });
      }
    } catch {
      // A single failing channel must not take the whole bounce down.
    }
  }
}

async function renderStems(kind: 'synth' | 'sampler', jobs: StemJob[]): Promise<Map<number, SynthStem>> {
  const stems = new Map<number, SynthStem>();
  if (jobs.length === 0) return stems;

  if (typeof Worker === 'undefined') {
    mainThreadStems(kind, jobs, stems);
    return stems;
  }

  const useShared =
    typeof SharedArrayBuffer === 'function' &&
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;

  const prepared: StemJob[] = jobs.map((job) => {
    if (!useShared) return { ...job, shared: undefined };
    const shared = new SharedArrayBuffer(outputFrames(kind, job) * 2 * 4);
    return { ...job, shared };
  });

  const hardware = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;
  const workerCount = Math.min(Math.max(1, Math.min(8, hardware)), prepared.length);
  let workers: Worker[];
  try {
    workers = Array.from(
      { length: workerCount },
      () => new Worker(new URL('./synthRender.worker.ts', import.meta.url), { type: 'module' }),
    );
  } catch {
    mainThreadStems(kind, prepared, stems);
    return stems;
  }

  await new Promise<void>((resolve) => {
    let nextJob = 0;
    let completed = 0;
    const alive = new Set(workers);
    const inFlight = new Map<Worker, number>();

    const dispatch = (worker: Worker): void => {
      if (nextJob >= prepared.length || !alive.has(worker) || inFlight.has(worker)) return;
      const jobId = nextJob;
      nextJob += 1;
      inFlight.set(worker, jobId);
      const request: WorkerRequest = { type: 'render', jobId, kind, job: prepared[jobId]! };
      worker.postMessage(request);
    };

    const settle = (): void => {
      if (completed >= prepared.length || alive.size === 0) resolve();
    };

    for (const worker of workers) {
      worker.onmessage = (event: MessageEvent<WorkerResult>) => {
        const msg = event.data;
        if (!msg || msg.type !== 'result') return;
        inFlight.delete(worker);
        completed += 1;
        const job = prepared[msg.jobId];
        if (msg.ok && job) {
          if (msg.shared && job.shared) {
            const frames = outputFrames(kind, job);
            const left = new Float32Array(job.shared, 0, frames);
            const right = new Float32Array(job.shared, frames * 4, frames);
            stems.set(msg.channelId, { left, right, sampleRate: msg.sampleRate ?? (job as SynthRenderJob).sampleRate });
          } else if (msg.left && msg.right) {
            stems.set(msg.channelId, {
              left: msg.left,
              right: msg.right,
              sampleRate: msg.sampleRate ?? (job as SynthRenderJob).sampleRate,
            });
          }
        }
        dispatch(worker);
        settle();
      };
      worker.onerror = () => {
        const lost = inFlight.get(worker);
        inFlight.delete(worker);
        if (lost !== undefined) completed += 1;
        alive.delete(worker);
        // Hand any queued work to the surviving workers.
        for (const other of alive) dispatch(other);
        settle();
      };
      dispatch(worker);
    }
  });

  for (const worker of workers) worker.terminate();
  // Any job that never produced a result (worker error, crash, blocked module)
  // is rendered synchronously so the bounce still completes.
  mainThreadStems(kind, prepared, stems);
  return stems;
}

/** Render one synth stem per channel in the worker pool. */
export function renderSynthStems(jobs: SynthRenderJob[]): Promise<Map<number, SynthStem>> {
  return renderStems('synth', jobs);
}

/** Render one sampler stem per channel in the worker pool. */
export function renderSamplerStems(jobs: SamplerRenderJob[]): Promise<Map<number, SynthStem>> {
  return renderStems('sampler', jobs);
}
