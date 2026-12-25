import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { isPathInside } from './paths.js';

/**
 * Helper streaming media lokal (Drive D) untuk Modul 1-3.
 * Semua path dari klien di-resolve relatif terhadap MEDIA_BASE_DIR dan
 * diverifikasi tetap di dalam folder tersebut (anti path traversal).
 */

const MIME_TYPES = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
});

export function mimeForFile(filePath) {
  return MIME_TYPES[path.extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream';
}

/**
 * Ubah input path (relatif terhadap media/asset, boleh diawali "media/asset/",
 * boleh memakai backslash) menjadi path relatif POSIX yang aman.
 */
export function sanitizeMediaRelative(input) {
  let raw = String(input ?? '').trim();
  if (!raw) {
    throw new AppError('Parameter path media wajib diisi.', { code: 'MEDIA_PATH_REQUIRED', status: 400 });
  }
  if (raw.includes('\0')) {
    throw new AppError('Path media tidak aman.', { code: 'UNSAFE_PATH', status: 403 });
  }
  try {
    raw = decodeURIComponent(raw);
  } catch {
    throw new AppError('Encoding path media tidak valid.', { code: 'INVALID_MEDIA_PATH', status: 400 });
  }
  if (raw.includes('\0')) {
    throw new AppError('Path media tidak aman.', { code: 'UNSAFE_PATH', status: 403 });
  }

  raw = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = raw.toLowerCase();
  if (lower.startsWith('media/asset/')) raw = raw.slice('media/asset/'.length);
  else if (lower.startsWith('media/')) raw = raw.slice('media/'.length);

  const segments = [];
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..' || segment.includes(':') || /[<>"|?*\u0000-\u001F]/.test(segment)) {
      throw new AppError('Path media tidak aman (di luar folder media/asset).', { code: 'UNSAFE_PATH', status: 403 });
    }
    segments.push(segment);
  }
  if (!segments.length) {
    throw new AppError('Path media tidak lengkap.', { code: 'MEDIA_PATH_REQUIRED', status: 400 });
  }
  return segments.join('/');
}

/**
 * Resolve path media ke file absolut di dalam env.mediaBaseDir.
 * @returns {{ relative: string, absolute: string, size: number, mime: string, name: string }}
 */
export function resolveMediaFile(input, { mustExist = true } = {}) {
  const relative = sanitizeMediaRelative(input);
  const mediaRoot = path.resolve(env.mediaBaseDir);
  const absolute = path.resolve(mediaRoot, ...relative.split('/'));

  if (!isPathInside(absolute, mediaRoot) || absolute === mediaRoot) {
    throw new AppError('Path media tidak aman (di luar folder media/asset).', { code: 'UNSAFE_PATH', status: 403 });
  }

  let size = 0;
  if (mustExist) {
    let stats;
    try {
      stats = fs.statSync(absolute);
    } catch {
      throw new AppError(`File media tidak ditemukan: ${relative}`, { code: 'MEDIA_NOT_FOUND', status: 404 });
    }
    if (!stats.isFile()) {
      throw new AppError(`Path media bukan file: ${relative}`, { code: 'MEDIA_NOT_FOUND', status: 404 });
    }
    size = stats.size;
  }

  return {
    relative,
    absolute,
    size,
    mime: mimeForFile(absolute),
    name: path.basename(absolute)
  };
}

/**
 * Kirim file media dengan dukungan HTTP Range (bisa di-seek di <video>/<audio>).
 * `res.sendFile` milik Express memakai paket `send` yang menangani Range, HEAD,
 * ETag/Last-Modified, dan 206 Partial Content secara otomatis.
 */
export function sendMediaFile(res, file, { downloadName = '', cacheControl = 'no-store' } = {}) {
  const safeName = String(downloadName || file.name || 'media').replace(/["\r\n]/g, '_');
  res.set({
    'Content-Type': file.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'Content-Disposition': `inline; filename="${safeName}"`
  });
  res.sendFile(file.absolute, {
    dotfiles: 'deny',
    acceptRanges: true,
    cacheControl: false,
    lastModified: true,
    etag: true
  });
}
