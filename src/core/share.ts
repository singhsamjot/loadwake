import { LIMITS } from './parse.js';

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  writer.write(bytes as Uint8Array<ArrayBuffer>).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    // Stop early so a crafted link cannot expand without bound.
    if (size > limit) {
      await reader.cancel();
      throw new Error('Shared topology is too large.');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Compress text into a URL-safe string. */
export async function encodeShare(text: string): Promise<string> {
  const bytes = await pipe(new TextEncoder().encode(text), new CompressionStream('deflate-raw'), LIMITS.inputBytes * 2);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function decodeShare(code: string): Promise<string> {
  if (code.length > LIMITS.inputBytes * 2) throw new Error('Shared topology is too large.');
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(code.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  } catch {
    throw new Error('This share link is damaged.');
  }
  try {
    return new TextDecoder().decode(await pipe(bytes, new DecompressionStream('deflate-raw'), LIMITS.inputBytes));
  } catch (e) {
    if ((e as Error).message.includes('too large')) throw e;
    throw new Error('This share link is damaged.');
  }
}
