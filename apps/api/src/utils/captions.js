import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './paths.js';

// Caption pendek: maksimal 6 kata (5-6 kata per layar) agar mudah dibaca di layar vertikal.
const MAX_CHARS_PER_CUE = 42;
const MAX_WORDS_PER_CUE = 6;

function roundTime(value) {
  return Math.round(Math.max(0, value) * 100) / 100;
}

function pad(value, length = 2) {
  return String(value).padStart(length, '0');
}

export function splitTextForCaptions(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const sentences = normalized
    .split(/(?<=[.!?…])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);

  const chunks = [];
  for (const sentence of sentences) {
    if (sentence.length <= MAX_CHARS_PER_CUE && sentence.split(' ').length <= MAX_WORDS_PER_CUE) {
      chunks.push(sentence);
      continue;
    }

    const words = sentence.split(' ');
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      const tooLong = candidate.length > MAX_CHARS_PER_CUE;
      const tooManyWords = candidate.split(' ').length > MAX_WORDS_PER_CUE;
      if (current && (tooLong || tooManyWords)) {
        chunks.push(current);
        current = word;
      } else {
        current = candidate;
      }
    }
    if (current) chunks.push(current);
  }
  return chunks;
}

export function buildFallbackCues(text, durationSeconds) {
  const chunks = splitTextForCaptions(text);
  const duration = Number(durationSeconds) > 0 ? Number(durationSeconds) : 0;
  if (!chunks.length || duration <= 0) return [];

  // Estimasi durasi kata: tiap potongan diberi porsi waktu sesuai jumlah katanya
  // (bukan jumlah karakter) agar sinkron dengan tempo bacaan voiceover.
  const weights = chunks.map((chunk) => Math.max(chunk.split(/\s+/).filter(Boolean).length, 1));
  const totalWeight = weights.reduce((sum, value) => sum + value, 0);
  let cursor = 0;

  return chunks.map((chunk, index) => {
    const span = (weights[index] / totalWeight) * duration;
    const cue = {
      start: roundTime(cursor),
      end: roundTime(index === chunks.length - 1 ? duration : cursor + span),
      text: chunk
    };
    cursor += span;
    return cue;
  }).filter((cue) => cue.end > cue.start);
}

/**
 * Menyesuaikan timing caption hasil Gemini ke durasi voiceover asli.
 * Jika caption tidak valid, buat otomatis dari naskah.
 */
export function normalizeCues(rawCues, durationSeconds, fallbackText = '') {
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) {
    return [];
  }

  const cleaned = (Array.isArray(rawCues) ? rawCues : [])
    .map((cue) => ({
      start: Number(cue?.start),
      end: Number(cue?.end),
      text: String(cue?.text ?? '').replace(/\s+/g, ' ').trim()
    }))
    .filter((cue) => Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end > cue.start && cue.text)
    .map((cue) => ({ ...cue, start: Math.max(0, cue.start) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (!cleaned.length) {
    return buildFallbackCues(fallbackText, duration);
  }

  const maxEnd = Math.max(...cleaned.map((cue) => cue.end));
  if (!Number.isFinite(maxEnd) || maxEnd <= 0) {
    return buildFallbackCues(fallbackText, duration);
  }

  const factor = duration / maxEnd;
  const normalized = [];
  let previousEnd = 0;

  for (const cue of cleaned) {
    let start = cue.start * factor;
    let end = Math.min(cue.end * factor, duration);
    if (start < previousEnd) start = previousEnd;
    if (start >= duration) break;
    if (end <= start) end = Math.min(duration, start + 0.25);
    if (end <= start) continue;

    normalized.push({
      start: roundTime(start),
      end: roundTime(end),
      text: cue.text
    });
    previousEnd = end;
  }

  return normalized.length ? normalized : buildFallbackCues(fallbackText, duration);
}

export function formatAssTime(seconds) {
  const totalCentis = Math.max(0, Math.round(Number(seconds) * 100));
  const centis = totalCentis % 100;
  const totalSeconds = Math.floor(totalCentis / 100);
  const secs = totalSeconds % 60;
  const mins = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  return `${hours}:${pad(mins)}:${pad(secs)}.${pad(centis)}`;
}

export function formatSrtTime(seconds) {
  const totalMs = Math.max(0, Math.round(Number(seconds) * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const secs = totalSeconds % 60;
  const mins = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  return `${pad(hours)}:${pad(mins)}:${pad(secs)},${pad(ms, 3)}`;
}

function escapeAssText(text) {
  return String(text ?? '')
    .replace(/\\/g, '/')
    .replace(/[{}]/g, '')
    .replace(/\r?\n/g, '\\N')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeSrtText(text) {
  return String(text ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

export function buildAss(cues, {
  playResX = 1080,
  playResY = 1920,
  fontName = 'Arial',
  fontSize = 64,
  marginV = 260,
  marginL = 80,
  marginR = 80,
  bold = true,
  primaryColor = '&H00FFFFFF',
  outlineColor = '&H00000000',
  backColor = '&H80000000&',
  borderStyle = 3,
  outline = 5,
  shadow = 1,
  alignment = 2
} = {}) {
  const lines = [
    '[Script Info]',
    '; Generated by Affiliate Clipper Suite',
    'ScriptType: v4.00+',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${fontName},${fontSize},${primaryColor},&H000000FF,${outlineColor},${backColor},${bold ? -1 : 0},0,0,0,100,100,0,0,${Number(borderStyle) || 1},${outline},${shadow},${alignment},${marginL},${marginR},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  for (const cue of cues) {
    const text = escapeAssText(cue.text);
    if (!text) continue;
    lines.push(`Dialogue: 0,${formatAssTime(cue.start)},${formatAssTime(cue.end)},Default,,0,0,0,,${text}`);
  }

  return `${lines.join('\n')}\n`;
}

export function buildSrt(cues) {
  const blocks = [];
  let index = 1;
  for (const cue of cues) {
    const text = escapeSrtText(cue.text);
    if (!text) continue;
    blocks.push(`${index}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${text}`);
    index += 1;
  }
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}

export function writeCaptions({ cues, assPath, srtPath, style }) {
  ensureDir(path.dirname(assPath));
  ensureDir(path.dirname(srtPath));
  fs.writeFileSync(assPath, buildAss(cues, style || {}), 'utf8');
  if (srtPath) fs.writeFileSync(srtPath, buildSrt(cues), 'utf8');
  return { assPath, srtPath, count: cues.length };
}
