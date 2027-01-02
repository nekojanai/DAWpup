/// <reference lib="webworker" />
import { renderSynthChannel, type SynthRenderJob } from './synthRenderer';
import { renderSamplerChannel, type SamplerRenderJob } from './samplerRenderer';

interface RenderRequest {
  type: 'render';
  jobId: number;
  kind: 'synth' | 'sampler';
  job: SynthRenderJob | SamplerRenderJob;
}

self.onmessage = (event: MessageEvent<RenderRequest>) => {
  const msg = event.data;
  if (!msg || msg.type !== 'render') return;
  try {
    if (msg.kind === 'synth') {
      const result = renderSynthChannel(msg.job as SynthRenderJob);
      if (msg.job.shared) {
        self.postMessage({ type: 'result', jobId: msg.jobId, channelId: result.channelId, ok: true, shared: true });
      } else {
        self.postMessage(
          { type: 'result', jobId: msg.jobId, channelId: result.channelId, ok: true, shared: false, left: result.left, right: result.right },
          { transfer: [result.left.buffer, result.right.buffer] },
        );
      }
    } else {
      const result = renderSamplerChannel(msg.job as SamplerRenderJob);
      if (msg.job.shared) {
        self.postMessage({
          type: 'result',
          jobId: msg.jobId,
          channelId: result.channelId,
          ok: true,
          shared: true,
          sampleRate: result.sampleRate,
        });
      } else {
        self.postMessage(
          {
            type: 'result',
            jobId: msg.jobId,
            channelId: result.channelId,
            ok: true,
            shared: false,
            sampleRate: result.sampleRate,
            left: result.left,
            right: result.right,
          },
          { transfer: [result.left.buffer, result.right.buffer] },
        );
      }
    }
  } catch (error) {
    self.postMessage({
      type: 'result',
      jobId: msg.jobId,
      channelId: msg.job.channelId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
