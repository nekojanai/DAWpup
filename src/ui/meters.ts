/** Peak/RMS helpers over AnalyserNode time-domain data. */

export function readPeak(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  // getFloatTimeDomainData() only fills `fftSize` samples; the tail of a larger
  // shared buffer still holds the previous track's data. Reading past fftSize
  // made every silent strip show the last loud track's peak (all mixer meters
  // lit up together). Read only the samples the analyser actually wrote.
  const n = Math.min(buffer.length, analyser.fftSize);
  let peak = 0;
  for (let i = 0; i < n; i += 1) {
    const value = Math.abs(buffer[i]!);
    if (value > peak) peak = value;
  }
  return peak;
}

export function readRms(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  const n = Math.min(buffer.length, analyser.fftSize);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const value = buffer[i]!;
    sum += value * value;
  }
  return Math.sqrt(sum / Math.max(1, n));
}

export function peakToDb(peak: number): number {
  if (peak <= 1e-6) return -96;
  return 20 * Math.log10(peak);
}

/** Map a linear peak to a 0..1 meter height using a -60 dB floor. */
export function meterScale(peak: number): number {
  const db = peakToDb(peak);
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

export function makeMeterBuffer(): Float32Array<ArrayBuffer> {
  return new Float32Array(1024);
}
