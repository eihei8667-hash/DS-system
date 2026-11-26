import { constants, lstatSync, mkdirSync } from 'node:fs';
import { link, lstat, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { MediaRetention } from '../core/media-retention.mjs';

const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const LOOPBACK = new Set(['127.0.0.1', '[::1]']);
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

export function adapterError(code, delivery = 'rejected') {
  return Object.assign(new Error(code), { code, delivery });
}

export function serviceUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw adapterError('url.invalid');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw adapterError('url.invalid');
  }
  const secure = url.protocol === 'https:';
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if ((!secure && !local) || url.username || url.password || url.hash) {
    throw adapterError('url.disallowed');
  }
  return url;
}

export async function readBounded(response, maxBytes, code) {
  const declaredBytes = response.headers.get('content-length');
  if (declaredBytes !== null && Number(declaredBytes) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw adapterError(code);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => {});
        throw adapterError(code);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function identifyImage(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_HEADER)) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  const gifHeader = bytes.toString('ascii', 0, 6);
  if (bytes.length >= 13 && (gifHeader === 'GIF87a' || gifHeader === 'GIF89a')) return 'image/gif';
  const webpChunk = bytes.toString('ascii', 12, 16);
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(webpChunk)) {
    return 'image/webp';
  }
  throw adapterError('media.unsupported-image');
}

function identifyMedia(bytes, kind) {
  if (kind === 'image') return identifyImage(bytes);
  if (!bytes.length) throw adapterError('media.invalid-bytes');
  if (kind === 'file') return bytes.subarray(0, 5).toString() === '%PDF-' ? 'application/pdf' : 'application/octet-stream';
  if (kind !== 'voice') throw adapterError('media.invalid-kind');
  const head = bytes.subarray(0, 16);
  if (head.subarray(0, 4).toString() === 'OggS') return 'audio/ogg';
  if (head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WAVE') return 'audio/wav';
  if (head.subarray(0, 3).toString() === 'ID3' || (head[0] === 255 && (head[1] & 224) === 224)) return 'audio/mpeg';
  if (head.includes(Buffer.from('#!SILK_V3'))) return 'audio/x-silk';
  if (head.subarray(4, 8).toString() === 'ftyp') return 'audio/mp4';
  if (head.subarray(0, 5).toString() === '#!AMR') return 'audio/amr';
  throw adapterError('media.unsupported-audio');
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export class MediaStore {
  #writes = new Map();
  #reads = new Map();
  #ready = false;

  constructor(directory, { maxBytes = 6 * 1024 * 1024, retention } = {}) {
    if (typeof directory !== 'string' || !directory || !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 || maxBytes > MAX_IMAGE_BYTES) {
      throw adapterError('media.invalid-config');
    }
    this.directory = resolve(directory);
    this.maxBytes = maxBytes;
    this.retention = retention && new MediaRetention(this.directory, { ...retention, maxBytes });
  }

  #protected() {
    return new Set([...this.#writes.keys(), ...this.#reads.keys()]);
  }

  initialize(legacyEvents = []) {
    if (!this.retention || this.#ready) return;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.directory);
    if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
      throw adapterError('media.unsafe-directory');
    }
    this.retention.initialize(legacyEvents);
    this.#ready = true;
  }

  retain(event) {
    this.initialize();
    this.retention?.retain(event, this.#protected());
  }

  scopeAvailable(event) {
    this.initialize();
    return this.retention ? this.retention.scopeAvailable(event) : (event?.media ?? []);
  }

  async sweep() {
    this.initialize();
    return this.retention?.sweep({ protectedIds: this.#protected() });
  }

  status() {
    this.initialize();
    return this.retention?.status();
  }

  close() {
    this.retention?.close();
  }

  async ensureDirectory() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
      throw adapterError('media.unsafe-directory');
    }
  }

  async put(input, { kind = 'image' } = {}) {
    if (!(input instanceof Uint8Array)) throw adapterError('media.invalid-bytes');
    if (input.byteLength > this.maxBytes) throw adapterError('media.too-large');
    const bytes = Buffer.from(input);
    const mime = identifyMedia(bytes, kind);
    const id = digest(bytes);
    const prior = this.#writes.get(id);
    if (prior) {
      await prior.promise;
      return { id, mime, size: bytes.length };
    }
    this.initialize();
    const activeBytes = [...this.#writes.values()].reduce((sum, item) => sum + item.size, 0);
    const known = this.retention?.canRead(id);
    this.retention?.admit(id, bytes.length, activeBytes, this.#protected());
    const promise = this.#write(bytes, id, mime, known, kind);
    this.#writes.set(id, { promise, size: known ? 0 : bytes.length });
    try {
      return await promise;
    } finally {
      this.#writes.delete(id);
    }
  }

  async #write(bytes, id, mime, known, kind) {
    if (known) {
      try {
        await this.#read(id, kind);
        return { id, mime, size: bytes.length };
      } catch (error) {
        if (error.code !== 'media.not-found') throw error;
      }
    }
    const output = join(this.directory, id);
    const temp = join(this.directory, `.${randomUUID()}.tmp`);
    await this.ensureDirectory();
    try {
      await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
      try {
        await link(temp, output);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await this.#read(id, kind);
      }
      this.retention?.addFile(id, bytes.length);
      return { id, mime, size: bytes.length };
    } catch (error) {
      if (error.delivery) throw error;
      throw adapterError('media.write-failed');
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async read(id, { kind = 'image' } = {}) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw adapterError('media.invalid-id');
    this.initialize();
    if (this.retention && !this.retention.canRead(id)) throw adapterError('media.not-found');
    this.#reads.set(id, (this.#reads.get(id) ?? 0) + 1);
    try {
      return await this.#read(id, kind);
    } finally {
      const remaining = this.#reads.get(id) - 1;
      if (remaining) this.#reads.set(id, remaining);
      else this.#reads.delete(id);
    }
  }

  async #read(id, kind) {
    let handle;
    try {
      await this.ensureDirectory();
      const file = join(this.directory, id);
      const info = await lstat(file);
      if (!info.isFile() || info.size > this.maxBytes ||
          (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
        throw adapterError('media.unsafe-file');
      }
      handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const bytes = await handle.readFile();
      if (bytes.length > this.maxBytes || digest(bytes) !== id) throw adapterError('media.corrupt-file');
      return { bytes, mime: identifyMedia(bytes, kind), size: bytes.length };
    } catch (error) {
      if (error.delivery) throw error;
      throw adapterError(error.code === 'ENOENT' ? 'media.not-found' : 'media.read-failed');
    } finally {
      await handle?.close();
    }
  }

  async download(value, { origins = [], fetchImpl = fetch, timeoutMs = 5000 } = {}) {
    const url = serviceUrl(value);
    const allowed = origins.some((origin) => serviceUrl(origin).origin === url.origin);
    if (!allowed) throw adapterError('media.origin-denied');
    let bytes;
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'image/png,image/jpeg,image/gif,image/webp' },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw adapterError('media.download-rejected');
      }
      bytes = await readBounded(response, this.maxBytes, 'media.too-large');
    } catch (error) {
      if (error.delivery) throw error;
      throw adapterError('media.download-failed');
    }
    return this.put(bytes);
  }
}
