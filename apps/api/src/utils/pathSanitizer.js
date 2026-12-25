import fs from 'node:fs';
import path from 'node:path';
import { AppError } from './errors.js';

/**
 * Sanitasi nama folder/judul untuk Modul 1 (Scrape & Dokumentasi).
 *
 * Aturan:
 * - Emoji, variation selector, ZWJ, dan karakter ilegal Windows (\ / : * ? " < > |) dibuang.
 * - Panjang nama folder dibatasi MAKSIMAL 60 karakter (aman untuk batas path Windows
 *   dan parser FFmpeg di modul berikutnya).
 * - Nama reserved Windows (CON, PRN, AUX, NUL, COM1-9, LPT1-9) diberi prefix "video-".
 * - Tidak boleh diakhiri titik atau spasi.
 */

export const MAX_FOLDER_LENGTH = 60;
const MIN_FOLDER_LENGTH = 8;

const WINDOWS_ILLEGAL = /[<>:"/\\|?*\u0000-\u001F\u007F]/g;
const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3]/gu;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function clampLength(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return MAX_FOLDER_LENGTH;
  return Math.max(MIN_FOLDER_LENGTH, Math.min(Math.trunc(parsed), MAX_FOLDER_LENGTH));
}

function sliceChars(value, maxLength) {
  return Array.from(value).slice(0, maxLength).join('').replace(/[-.]+$/g, '');
}

function cleanSegment(input, maxLength) {
  let value = String(input ?? '').normalize('NFKC');

  // 1) Buang emoji & komponennya, ganti dengan spasi agar kata tidak menempel.
  value = value.replace(EMOJI, ' ');
  // 2) Buang karakter ilegal Windows + karakter kontrol.
  value = value.replace(WINDOWS_ILLEGAL, ' ');
  // 3) Hanya izinkan huruf/angka Unicode, titik, underscore, dash, dan spasi.
  value = value.replace(/[^\p{L}\p{N}._\- ]/gu, ' ');
  // 4) Rapikan pemisah kata.
  value = value.replace(/\s+/g, '-').replace(/-+/g, '-').replace(/_+/g, '_');
  value = value.replace(/\.{2,}/g, '.');
  value = value.replace(/^[-. ]+|[-. ]+$/g, '');

  if (Array.from(value).length > maxLength) {
    value = sliceChars(value, maxLength);
  }
  return value;
}

/**
 * Mengubah judul/nama menjadi nama folder aman Windows, maksimal 60 karakter.
 */
export function sanitizeFolderName(input, { maxLength = MAX_FOLDER_LENGTH, fallback = 'video' } = {}) {
  const limit = clampLength(maxLength);

  let value = cleanSegment(input, limit);
  if (!value) value = cleanSegment(fallback, limit);
  if (!value) value = 'video';

  if (WINDOWS_RESERVED.test(value)) {
    const prefix = 'video-';
    value = prefix + sliceChars(value, limit - prefix.length);
  }
  if (!value) value = 'video';
  return value;
}

/** Alias eksplisit untuk sanitasi judul video. */
export function sanitizeTitle(input, options = {}) {
  return sanitizeFolderName(input, options);
}

/**
 * Menambahkan suffix unik (mis. video id) sambil tetap menjaga total <= maxLength (default 60).
 */
export function appendUniqueSuffix(baseName, suffix, maxLength = MAX_FOLDER_LENGTH) {
  const limit = clampLength(maxLength);
  const safeBase = sanitizeFolderName(baseName, { maxLength: limit, fallback: 'video' });
  const safeSuffix = sanitizeFolderName(suffix, { maxLength: 20, fallback: 'id' });
  const room = Math.max(MIN_FOLDER_LENGTH, limit - safeSuffix.length - 1);
  const trimmedBase = sliceChars(safeBase, room) || 'video';
  const combined = `${trimmedBase}-${safeSuffix}`;
  return Array.from(combined).length > limit ? sliceChars(combined, limit) : combined;
}

/** Tanggal sesi format DD.MM.YYYY (contoh: 25.12.2026). */
export function getSessionKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return `${day}.${month}.${d.getFullYear()}`;
}

/** Nama folder sesi: sesi(DD.MM.YYYY). */
export function getSessionFolder(dateOrKey = new Date()) {
  const key = typeof dateOrKey === 'string' && /^\d{2}\.\d{2}\.\d{4}$/.test(dateOrKey)
    ? dateOrKey
    : getSessionKey(dateOrKey);
  return `sesi(${key})`;
}

export function assertSafePathSegment(segment, label = 'folder') {
  const value = String(segment ?? '');
  if (!value || value === '.' || value === '..') {
    throw new AppError(`Nama ${label} kosong atau tidak aman.`, { code: 'UNSAFE_PATH', status: 500 });
  }
  if (WINDOWS_ILLEGAL.test(value) || value.endsWith('.') || value.endsWith(' ')) {
    // RegExp global bersifat stateful saat dipakai berulang; reset sebelum dipakai lagi.
    WINDOWS_ILLEGAL.lastIndex = 0;
    throw new AppError(`Nama ${label} mengandung karakter tidak aman: ${value}`, { code: 'UNSAFE_PATH', status: 500 });
  }
  WINDOWS_ILLEGAL.lastIndex = 0;
  if (WINDOWS_RESERVED.test(value)) {
    throw new AppError(`Nama ${label} memakai nama reserved Windows: ${value}`, { code: 'UNSAFE_PATH', status: 500 });
  }
  return value;
}

export function ensureDirSafe(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function isInside(childPath, parentPath) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Membuat struktur wajib:
 *   <mediaBaseDir>/sesi(DD.MM.YYYY)/<nama-video-tersanitasi>/{raw,assets,final}
 * dan mengembalikan seluruh path penting.
 */
export function ensureJobFolders({ mediaBaseDir, sessionFolder, jobFolder }) {
  const safeSession = assertSafePathSegment(sessionFolder, 'session_folder');
  const safeJob = assertSafePathSegment(jobFolder, 'job_folder');

  const mediaRoot = path.resolve(mediaBaseDir);
  const sessionDir = path.join(mediaRoot, safeSession);
  const jobDir = path.join(sessionDir, safeJob);
  if (!isInside(jobDir, mediaRoot) || jobDir === mediaRoot) {
    throw new AppError('Path job keluar dari MEDIA_BASE_DIR.', { code: 'UNSAFE_PATH', status: 500 });
  }

  const rawDir = ensureDirSafe(path.join(jobDir, 'raw'));
  const assetsDir = ensureDirSafe(path.join(jobDir, 'assets'));
  const finalDir = ensureDirSafe(path.join(jobDir, 'final'));

  return {
    mediaRoot,
    sessionDir,
    jobDir,
    rawDir,
    assetsDir,
    finalDir,
    infoJsonPath: path.join(rawDir, 'info.json'),
    metadataPath: path.join(jobDir, 'metadata.json'),
    rawVideoTemplate: path.join(rawDir, 'source.%(ext)s')
  };
}

export function toPosixPath(value) {
  return String(value).replace(/\\/g, '/');
}

/**
 * Mencatat path ganda: relative_path (relatif dari root proyek, separator '/')
 * dan local_path (path absolut lengkap di Drive D).
 */
export function buildPathRecord(projectRoot, absolutePath) {
  const localPath = path.resolve(absolutePath);
  const root = path.resolve(projectRoot);
  const relative = path.relative(root, localPath);
  const insideRoot = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  return {
    relative_path: toPosixPath(insideRoot ? relative : localPath),
    local_path: localPath
  };
}
