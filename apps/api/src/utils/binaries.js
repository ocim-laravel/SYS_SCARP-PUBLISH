import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function cleanPathEntries() {
  return String(process.env.PATH || '')
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function findOnPath(candidates) {
  const pathEntries = cleanPathEntries();
  for (const candidate of candidates) {
    for (const dir of pathEntries) {
      const full = path.join(dir, candidate);
      if (isFile(full)) return full;
    }
  }
  return null;
}

function pickFirst(paths) {
  for (const candidate of paths) {
    if (candidate && isFile(candidate)) return path.resolve(candidate);
  }
  return null;
}

export function resolveYtDlp() {
  return pickFirst([
    env.ytDlpPath,
    path.join(env.projectRoot, 'bin', 'yt-dlp.exe'),
    findOnPath(['yt-dlp.exe', 'yt-dlp.cmd', 'yt-dlp.bat', 'yt-dlp'])
  ]);
}

export function resolveFfmpeg() {
  return pickFirst([
    env.ffmpegPath,
    path.join(env.projectRoot, 'bin', 'ffmpeg.exe'),
    findOnPath(['ffmpeg.exe', 'ffmpeg'])
  ]);
}

export function resolveFfprobe() {
  return pickFirst([
    env.ffprobePath,
    path.join(env.projectRoot, 'bin', 'ffprobe.exe'),
    findOnPath(['ffprobe.exe', 'ffprobe'])
  ]);
}

export function getBinaryStatus() {
  const ytdlp = resolveYtDlp();
  const ffmpeg = resolveFfmpeg();
  const ffprobe = resolveFfprobe();
  return {
    ytdlp: { available: Boolean(ytdlp), path: ytdlp },
    ffmpeg: { available: Boolean(ffmpeg), path: ffmpeg },
    ffprobe: { available: Boolean(ffprobe), path: ffprobe }
  };
}
