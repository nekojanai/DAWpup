/** Base64 helpers for embedding small binary assets in the project JSON. */

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** Cheap, stable revision marker for persisted binary blobs. */
export function binaryFingerprint(base64: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < base64.length; i += 1) {
    hash ^= base64.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${base64.length}:${hash.toString(16)}`;
}
