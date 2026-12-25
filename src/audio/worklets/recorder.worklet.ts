/**
 * Audio-input recorder worklet: copies the microphone input into transferable
 * chunks and outputs silence (the node still needs to be connected so Chrome
 * keeps processing it).
 */

const CHUNK_FRAMES = 4096;

class RecorderProcessor extends AudioWorkletProcessor {
  private left: Float32Array = new Float32Array(CHUNK_FRAMES);
  private right: Float32Array = new Float32Array(CHUNK_FRAMES);
  private filled = 0;

  private flush(): void {
    if (this.filled === 0) return;
    const left = this.left.slice(0, this.filled);
    const right = this.right.slice(0, this.filled);
    this.port.postMessage({ type: 'chunk', left, right }, [left.buffer, right.buffer]);
    this.left = new Float32Array(CHUNK_FRAMES);
    this.right = new Float32Array(CHUNK_FRAMES);
    this.filled = 0;
  }

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      if ((event.data as { type?: string }).type === 'flush') {
        this.flush();
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }

  override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0];
    const output = outputs[0];
    if (output) for (const channel of output) channel.fill(0);
    const inL = input?.[0];
    const inR = input?.[1] ?? inL;
    if (!inL) return true;
    let offset = 0;
    while (offset < inL.length) {
      const take = Math.min(inL.length - offset, CHUNK_FRAMES - this.filled);
      this.left.set(inL.subarray(offset, offset + take), this.filled);
      if (inR) this.right.set(inR.subarray(offset, offset + take), this.filled);
      else this.right.set(inL.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled >= CHUNK_FRAMES) this.flush();
    }
    return true;
  }
}

registerProcessor('dawpup-recorder', RecorderProcessor);
