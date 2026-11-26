import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { operationError } from '../core/errors.mjs';

const maximumInput = 256 * 1024 * 1024;
const maximumFrame = 2 * 1024 * 1024;

async function localMp4(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.size < 12 || info.size > maximumInput) {
    throw operationError('BILI_FRAME_INPUT_INVALID');
  }
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const bytes = Buffer.alloc(12);
    const read = await handle.read(bytes, 0, bytes.length, 0);
    const actual = await handle.stat();
    if (!actual.isFile() || actual.size !== info.size || read.bytesRead !== 12 || bytes.toString('ascii', 4, 8) !== 'ftyp') {
      throw operationError('BILI_FRAME_INPUT_INVALID');
    }
  } finally {
    await handle.close();
  }
}

function capture(path, seconds, spawnImpl, signal) {
  return new Promise((resolveResult, reject) => {
    const child = spawnImpl('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov', '-threads', '1',
      '-ss', String(seconds), '-enable_drefs', '0', '-use_absolute_path', '0',
      '-f', 'mov', '-i', path, '-an', '-sn', '-dn', '-map', '0:v:0',
      '-filter_threads', '1', '-vf', 'scale=640:640:force_original_aspect_ratio=decrease',
      '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-threads', '1', 'pipe:1'
    ], { shell: false, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let bytes = 0;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= maximumFrame) chunks.push(chunk);
      else child.kill();
    });
    child.once('error', error => reject(operationError(error.code === 'ENOENT'
      ? 'BILI_FFMPEG_REQUIRED' : 'BILI_FRAME_EXTRACTION_FAILED')));
    child.once('close', code => {
      const frame = Buffer.concat(chunks);
      if (code !== 0 || bytes > maximumFrame || frame[0] !== 0xff || frame[1] !== 0xd8 ||
          frame.at(-2) !== 0xff || frame.at(-1) !== 0xd9) {
        return reject(operationError('BILI_FRAME_EXTRACTION_FAILED'));
      }
      resolveResult(frame);
    });
  });
}

export async function extractBiliFrames(input, destination, rawOffsets, { spawnImpl = spawn } = {}) {
  if (!/^[0-9]{1,4}(?:,[0-9]{1,4}){0,2}$/.test(rawOffsets ?? '')) {
    throw operationError('BILI_FRAME_OFFSETS_INVALID');
  }
  const offsets = [...new Set(rawOffsets.split(',').map(Number))];
  if (offsets.some(value => value > 7200)) throw operationError('BILI_FRAME_OFFSETS_INVALID');
  const filename = resolve(input);
  if (!filename.toLowerCase().endsWith('.mp4')) throw operationError('BILI_FRAME_INPUT_INVALID');
  await localMp4(filename);
  const target = resolve(destination);
  try {
    await lstat(target);
    throw operationError('BILI_FRAME_DESTINATION_EXISTS');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const signal = AbortSignal.timeout(18_000);
  const captured = [];
  for (const seconds of offsets) captured.push([seconds, await capture(filename, seconds, spawnImpl, signal)]);
  await mkdir(target, { mode: 0o700 });
  for (const [seconds, frame] of captured) {
    await writeFile(join(target, `t-${seconds}.jpg`), frame, { flag: 'wx', mode: 0o600 });
  }
  await writeFile(join(target, 'COMPLETE'), 'DS-system local frames 1\n', { flag: 'wx', mode: 0o600 });
  return { frames: captured.length };
}
