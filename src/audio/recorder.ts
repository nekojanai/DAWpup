import { concatRecording } from '../core/recording';

export interface RecordingResult {
  left: Float32Array<ArrayBuffer>;
  right: Float32Array<ArrayBuffer>;
  sampleRate: number;
  seconds: number;
}

/**
 * Microphone/line-in recorder built on a dedicated AudioWorklet. The worklet
 * transfers planar chunks to the main thread; stop() flushes the tail and builds
 * the final planar buffers. The node is routed to a zero-gain sink so monitoring
 * never feeds back while still keeping the graph alive.
 */
export class AudioInputRecorder {
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private left: Float32Array[] = [];
  private right: Float32Array[] = [];
  private flushed: (() => void) | null = null;
  private sampleRate = 48000;

  get active(): boolean {
    return this.stream !== null;
  }

  get chunks(): number {
    return this.left.length;
  }

  async start(
    ctx: AudioContext,
    options: { stream?: MediaStream; deviceId?: string; monitor?: boolean } = {},
  ): Promise<void> {
    if (this.stream) return;
    if (!navigator.mediaDevices?.getUserMedia && !options.stream) {
      throw new Error('Microphone capture is not available in this browser');
    }
    const constraints: MediaStreamConstraints = {
      audio: {
        deviceId: options.deviceId ? { exact: options.deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    };
    const stream = options.stream ?? (await navigator.mediaDevices.getUserMedia(constraints));
    this.stream = stream;
    this.sampleRate = ctx.sampleRate;
    this.left = [];
    this.right = [];
    try {
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'dawpup-recorder', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      const sink = ctx.createGain();
      sink.gain.value = options.monitor ? 0.8 : 0;
      node.port.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string; left?: Float32Array; right?: Float32Array };
        if (data.type === 'chunk' && data.left && data.right) {
          this.left.push(data.left);
          this.right.push(data.right);
        } else if (data.type === 'flushed') {
          this.flushed?.();
          this.flushed = null;
        }
      };
      source.connect(node).connect(sink).connect(ctx.destination);
      this.source = source;
      this.node = node;
      this.sink = sink;
    } catch (error) {
      await this.releaseStream();
      throw error;
    }
  }

  async stop(): Promise<RecordingResult | null> {
    const node = this.node;
    if (!node) {
      await this.releaseStream();
      return null;
    }
    await new Promise<void>((resolve) => {
      this.flushed = resolve;
      node.port.postMessage({ type: 'flush' });
      window.setTimeout(() => {
        if (this.flushed) {
          this.flushed = null;
          resolve();
        }
      }, 500);
    });
    const left = concatRecording(this.left);
    const right = this.right.length > 0 ? concatRecording(this.right) : new Float32Array(left);
    this.left = [];
    this.right = [];
    this.cleanupNodes();
    await this.releaseStream();
    if (left.length === 0) return null;
    return { left, right, sampleRate: this.sampleRate, seconds: left.length / this.sampleRate };
  }

  private cleanupNodes(): void {
    try {
      this.source?.disconnect();
    } catch {
      // already disconnected
    }
    try {
      this.node?.disconnect();
    } catch {
      // already disconnected
    }
    try {
      this.sink?.disconnect();
    } catch {
      // already disconnected
    }
    this.source = null;
    this.node = null;
    this.sink = null;
  }

  private async releaseStream(): Promise<void> {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
  }
}
