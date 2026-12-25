import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from './errors.js';

export function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function isPathInside(childPath, parentPath) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function relativeToRoot(absolutePath, root = env.projectRoot) {
  return toPosix(path.relative(path.resolve(root), path.resolve(absolutePath)));
}

export function formatSessionKey(date = new Date()) {
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  return `${day}.${month}.${year}`;
}

export function sessionFolderFromKey(sessionKey) {
  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(String(sessionKey))) {
    throw new AppError(`session_key tidak valid: ${sessionKey}`, { code: 'INVALID_SESSION_KEY', status: 500 });
  }
  return `sesi(${sessionKey})`;
}

export function assertSafePathSegment(segment, label = 'folder') {
  const value = String(segment ?? '');
  if (!value || value === '.' || value === '..') {
    throw new AppError(`Nama ${label} kosong atau tidak aman.`, { code: 'UNSAFE_PATH', status: 500 });
  }
  if (/[<>:"/\\|?*\u0000-\u001F]/.test(value) || value.endsWith('.') || value.endsWith(' ')) {
    throw new AppError(`Nama ${label} mengandung karakter tidak aman: ${value}`, { code: 'UNSAFE_PATH', status: 500 });
  }
  return value;
}

/**
 * Struktur: media/asset/sesi(DD.MM.YYYY)/<nama-video-tersanitasi>/{raw,assets,final}
 */
export function getJobPaths({ sessionFolder, jobFolder }) {
  assertSafePathSegment(sessionFolder, 'session_folder');
  assertSafePathSegment(jobFolder, 'job_folder');

  const mediaRoot = path.resolve(env.mediaBaseDir);
  const jobDir = path.resolve(mediaRoot, sessionFolder, jobFolder);
  if (!isPathInside(jobDir, mediaRoot) || jobDir === mediaRoot) {
    throw new AppError('Path job keluar dari MEDIA_BASE_DIR.', { code: 'UNSAFE_PATH', status: 500 });
  }

  return {
    mediaRoot,
    jobDir,
    rawDir: path.join(jobDir, 'raw'),
    assetsDir: path.join(jobDir, 'assets'),
    finalDir: path.join(jobDir, 'final'),
    metadataPath: path.join(jobDir, 'metadata.json')
  };
}

export function resolveInside(baseDir, relativeOrAbsolutePath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, relativeOrAbsolutePath);
  if (!isPathInside(target, base)) {
    throw new AppError(`Path keluar dari folder yang diizinkan: ${relativeOrAbsolutePath}`, {
      code: 'UNSAFE_PATH',
      status: 500
    });
  }
  return target;
}
