import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { resolveFfmpeg, resolveFfprobe } from '../utils/binaries.js';
import { logger } from '../utils/logger.js';
import { ensureDir, isPathInside, toPosix } from '../utils/paths.js';
import { runCommand } from '../utils/process.js';
import { events } from './events.js';
import { renderQueue } from './renderQueue.js';
import { createProgress } from './progress.js';

const RENDER_TIMEOUT_MS = 45 * 60 * 1000;
const encoderProbeCache = new Map();

export function loadPreset(presetPath = env.presetPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(presetPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new AppError(`Preset FFmpeg tidak dapat dibaca (${presetPath}): ${error.message}`, {
      code: 'PRESET_INVALID',
      status: 500
    });
  }

  if (!parsed?.video || !parsed?.encoders || !parsed?.audio || !parsed?.container) {
    throw new AppError('Preset FFmpeg tidak lengkap: butuh video, encoders, audio, dan container.', {
      code: 'PRESET_INVALID',
      status: 500
    });
  }
  return parsed;
}

function ffmpegMediaArg(filePath, cwd) {
  const absolute = path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(cwd || process.cwd(), filePath);

  if (cwd) {
    const relative = path.relative(path.resolve(cwd), absolute);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      return toPosix(relative);
    }
  }
  return toPosix(absolute);
}

/**
 * Escape path untuk filtergraph FFmpeg (subtitles=...).
 * Jika file berada di dalam cwd job, dipakai path relatif agar huruf drive ':' tidak perlu di-escape.
 */
export function escapeFilterPath(filePath, cwd) {
  const absolute = path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(cwd || process.cwd(), filePath);

  let target = absolute;
  if (cwd) {
    const relative = path.relative(path.resolve(cwd), absolute);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      target = relative;
    }
  }

  return toPosix(target).replace(/([:'\[\],; ])/g, '\\$1');
}

export function isAv1Encoder(preset, encoder) {
  const name = String(encoder ?? '').trim();
  if (!name) return true;
  if (/av1/i.test(name)) return true;
  const forbidden = Array.isArray(preset?.encoders?.forbidden) ? preset.encoders.forbidden : [];
  const lower = name.toLowerCase();
  return forbidden.some((item) => String(item).toLowerCase() === lower);
}

/**
 * Guardrail: encoder AV1 dilarang keras (GTX 1650 Turing tidak mendukung encode AV1).
 */
export function assertEncoderAllowed(preset, encoder) {
  if (isAv1Encoder(preset, encoder)) {
    throw new AppError(`Encoder "${encoder}" tidak diizinkan: AV1 dilarang (GTX 1650 Turing tidak mendukung encode AV1). Gunakan h264_nvenc atau libx264.`, {
      code: 'ENCODER_NOT_ALLOWED',
      status: 500
    });
  }
  if (!preset?.encoders?.[encoder] || typeof preset.encoders[encoder] !== 'object') {
    throw new AppError(`Encoder "${encoder}" tidak dikonfigurasi di preset.`, {
      code: 'PRESET_INVALID',
      status: 500
    });
  }
  return true;
}

export function buildSrtForceStyle(preset) {
  const sub = preset?.subtitle || {};
  if (typeof sub.srtForceStyle === 'string' && sub.srtForceStyle.trim()) return sub.srtForceStyle.trim();
  return [
    `FontName=${sub.fontName || 'Arial'}`,
    `FontSize=${Number(sub.srtFontSize) || 20}`,
    `Bold=${sub.bold === false ? 0 : 1}`,
    `PrimaryColour=${sub.primaryColor || '&H00FFFFFF'}`,
    `OutlineColour=${sub.outlineColor || '&H00000000'}`,
    `BackColour=${sub.backColor || '&H80000000'}`,
    `Outline=${Number.isFinite(Number(sub.outline)) ? Number(sub.outline) : 2}`,
    `Shadow=${Number.isFinite(Number(sub.shadow)) ? Number(sub.shadow) : 1}`,
    `Alignment=${Number(sub.alignment) || 2}`,
    `MarginV=${Number(sub.srtMarginV) || 40}`
  ].join(',');
}

function evenDimension(value) {
  return Math.max(2, Math.round(Number(value) / 2) * 2);
}

/**
 * Filter video:
 * 1) zoom halus 1.12x + geser crop (visual_transform) untuk memotong teks pojok kiri atas
 *    bawaan sumber sekaligus mengubah visual hash
 * 2) trim durasi (opsional) untuk memangkas outro/watermark di akhir video sumber
 * 3) color tweak eq ringan (brightness/contrast/saturation)
 * 4) burn-in subtitle: prioritas .ass, fallback .srt (dengan force_style tebal kontras tinggi)
 */
export function buildVideoFilter(preset, { captionsAssPath, captionsSrtPath, cwd, trimDuration } = {}) {
  const { width, height, fps, pixelFormat } = preset.video;
  if (!width || !height || !fps) {
    throw new AppError('Preset video harus memiliki width, height, dan fps.', { code: 'PRESET_INVALID', status: 500 });
  }
  if (preset.video.scaleMode && preset.video.scaleMode !== 'cover') {
    throw new AppError(`scaleMode "${preset.video.scaleMode}" belum didukung (gunakan "cover").`, {
      code: 'PRESET_INVALID',
      status: 500
    });
  }
  if (pixelFormat !== 'yuv420p') {
    throw new AppError(`pixelFormat "${pixelFormat}" tidak diizinkan; gunakan yuv420p.`, { code: 'PRESET_INVALID', status: 500 });
  }

  const filters = [];
  const trim = Number(trimDuration);
  if (Number.isFinite(trim) && trim > 0) {
    filters.push(`trim=duration=${trim.toFixed(3)}`);
    filters.push('setpts=PTS-STARTPTS');
  }

  const transform = preset.transform || {};
  const vt = preset.visual_transform || {};
  // visual_transform diutamakan; transform lama tetap didukung sebagai fallback.
  const zoom = Number(vt.zoom_scale ?? transform.zoom_scale ?? transform.zoom);
  const offsetX = Number(vt.offset_x ?? vt.offsetX ?? transform.offset_x ?? transform.offsetX ?? 0) || 0;
  const offsetY = Number(vt.offset_y ?? vt.offsetY ?? transform.offset_y ?? transform.offsetY ?? 0) || 0;
  if (Number.isFinite(zoom) && zoom > 1) {
    // Zoom halus: perbesar kanvas sedikit lalu crop kembali ke ukuran target dengan sedikit geser.
    const zoomW = evenDimension(width * zoom);
    const zoomH = evenDimension(height * zoom);
    const maxX = Math.max(0, zoomW - width);
    const maxY = Math.max(0, zoomH - height);
    const cropX = Math.min(maxX, Math.max(0, Math.round((zoomW - width) / 2 + offsetX * zoomW)));
    const cropY = Math.min(maxY, Math.max(0, Math.round((zoomH - height) / 2 + offsetY * zoomH)));
    filters.push(`scale=${zoomW}:${zoomH}:force_original_aspect_ratio=increase`);
    filters.push(`crop=${width}:${height}:${cropX}:${cropY}`);
  } else {
    filters.push(`scale=${width}:${height}:force_original_aspect_ratio=increase`);
    filters.push(`crop=${width}:${height}`);
  }

  const colorTweak = typeof vt.color_tweak === 'string' && vt.color_tweak.trim()
    ? vt.color_tweak.trim()
    : (typeof transform.color_tweak === 'string' && transform.color_tweak.trim() ? transform.color_tweak.trim() : '');
  const eq = transform.eq;
  if (colorTweak) {
    filters.push(colorTweak);
  } else if (eq && typeof eq === 'object') {
    const parts = [];
    for (const key of ['brightness', 'contrast', 'saturation']) {
      if (eq[key] === undefined || eq[key] === null || eq[key] === '') continue;
      const value = Number(eq[key]);
      if (Number.isFinite(value)) parts.push(`${key}=${value}`);
    }
    if (parts.length) filters.push(`eq=${parts.join(':')}`);
  }

  filters.push('setsar=1', `fps=${fps}`);

  if (captionsAssPath) {
    filters.push(`subtitles=${escapeFilterPath(captionsAssPath, cwd)}`);
  } else if (captionsSrtPath) {
    const forceStyle = buildSrtForceStyle(preset);
    filters.push(`subtitles=${escapeFilterPath(captionsSrtPath, cwd)}${forceStyle ? `:force_style='${forceStyle}'` : ''}`);
  }

  return filters.join(',');
}

export function buildEncoderArgs(preset, encoder) {
  const settings = preset?.encoders?.[encoder];
  if (!settings || typeof settings !== 'object') {
    throw new Error(`Encoder "${encoder}" tidak dikonfigurasi di preset.`);
  }

  const args = [];
  for (const [key, value] of Object.entries(settings)) {
    if (value === null || value === undefined || value === false) continue;
    args.push(`-${key}`, String(value));
  }
  return args;
}

const BROLL_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const DEFAULT_BROLL_EXTS = ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'jpg', 'jpeg', 'png', 'webp'];

/**
 * Ambil trim_end_seconds dari edit per-job (bila diisi) atau dari preset.
 * Default 3.5 detik: memangkas outro / watermark kanal sumber di akhir video.
 */
export function resolveTrimEndSeconds(preset, edit = {}) {
  const candidates = [
    edit?.trim_end_seconds,
    edit?.trimTailSeconds,
    edit?.trimTail,
    preset?.trim_end_seconds,
    preset?.processing?.trim_end_seconds
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return 3.5;
}

/**
 * Deteksi file visual produk di folder job: assets/product_broll.<ext>
 * (video atau gambar). Mengembalikan null bila tidak ada.
 */
export function findProductBroll(jobDir, preset) {
  const cfg = preset?.product_broll || {};
  if (cfg.enabled === false) return null;
  const cwd = path.resolve(jobDir);
  const basename = String(cfg.basename || 'product_broll').replace(/[^a-zA-Z0-9_-]/g, '') || 'product_broll';
  const exts = Array.isArray(cfg.extensions) && cfg.extensions.length
    ? cfg.extensions.map((ext) => String(ext).replace(/^\./, '').toLowerCase())
    : DEFAULT_BROLL_EXTS;

  for (const ext of exts) {
    const abs = path.join(cwd, 'assets', `${basename}.${ext}`);
    if (!isPathInside(abs, cwd)) continue;
    try {
      if (fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) {
        return {
          rel: toPosix(path.relative(cwd, abs)),
          abs,
          ext: `.${ext}`,
          isImage: BROLL_IMAGE_EXTS.has(`.${ext}`)
        };
      }
    } catch {
      // lanjut ke ekstensi berikutnya
    }
  }
  return null;
}

/**
 * Argumen FFmpeg lengkap.
 * - Mode voiceover (voiceInput diisi / assets/voiceover.mp3 terdeteksi):
 *   audio asli video sumber dibuang 100% (-an pada input video, hanya voiceover yang di-map),
 *   voiceover dinormalisasi loudnorm + BGM opsional di-mix (volume rendah 0.12),
 *   video sumber di-loop bila lebih pendek dari voiceover dan dipangkas trim_end_seconds.
 * - Mode legacy tanpa voiceover (voiceInput kosong): audio asli dipertahankan / opsional dibisukan.
 * - B-Roll produk (productBroll): overlay visual produk pada 5 detik terakhir (CTA keranjang kuning).
 * - Metadata dihapus 100% (-map_metadata -1 -map_chapters -1) + -fflags +bitexact.
 */
export function buildFfmpegArgs({
  preset,
  cwd,
  rawInput,
  voiceInput,
  captionsAssPath,
  captionsSrtPath,
  bgmInput,
  outputPath,
  encoder,
  edit = {},
  productBroll = null
}) {
  assertEncoderAllowed(preset, encoder);

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
  const bgmCfg = preset.audio?.bgm || {};
  const normalization = preset.audio?.normalization || {};
  const loudnorm = normalization.enabled
    ? `${normalization.filter || 'loudnorm'}=${normalization.params || 'I=-16:TP=-1.5:LRA=11'}`
    : '';
  const audioCodecArgs = [
    '-c:a', preset.audio.codec,
    '-b:a', String(preset.audio.bitrate),
    '-ar', String(preset.audio.sampleRate),
    '-ac', String(preset.audio.channels)
  ];
  const tailArgs = [];
  if (preset.processing?.shortest !== false) tailArgs.push('-shortest');
  if (preset.container?.movflags) tailArgs.push('-movflags', preset.container.movflags);
  if (preset.processing?.stripMetadata !== false) {
    // Hapus metadata global + per-stream, lalu cegah muxer MP4 menulis tag encoder/handler bawaan.
    tailArgs.push(
      '-map_metadata', '-1',
      '-map_chapters', '-1',
      '-map_metadata:s:v', '-1',
      '-map_metadata:s:a', '-1',
      '-metadata:s:v:0', 'encoder=',
      '-metadata:s:a:0', 'encoder=',
      '-empty_hdlr_name', 'true',
      '-write_tmcd', '0'
    );
  }
  if (preset.processing?.bitexact !== false) tailArgs.push('-fflags', '+bitexact');
  if (preset.container?.format) tailArgs.push('-f', preset.container.format);
  tailArgs.push(ffmpegMediaArg(outputPath, cwd));

  const broll = productBroll && productBroll.rel ? productBroll : null;
  const brollDuration = Math.max(0.1, Number(broll?.duration) || Number(preset.product_broll?.duration_seconds) || 5);
  const brollStart = Math.max(0, Number(broll?.start) || 0);
  const brollWidth = evenDimension((Number(preset.product_broll?.width_ratio) || 0.62) * (Number(preset.video.width) || 1080));
  const videoFps = Number(preset.video.fps) || 30;
  const appendBrollInput = () => {
    if (!broll) return;
    if (broll.isImage) {
      args.push('-loop', '1', '-framerate', String(videoFps), '-t', String(brollDuration), '-i', broll.rel);
    } else {
      args.push('-stream_loop', '-1', '-t', String(brollDuration), '-i', broll.rel);
    }
  };
  const brollFilterParts = (productIdx) => ([
    `[${productIdx}:v:0]fps=${videoFps},scale=${brollWidth}:-2[broll]`,
    `[vbase][broll]overlay=(W-w)/2:(H-h)/2:enable='gte(t,${Number(brollStart.toFixed(3))})'[vout]`
  ]);

  if (voiceInput) {
    // Mode voiceover: audio asli sumber TIDAK dipakai sama sekali.
    args.push('-an');
    if (preset.processing?.loopVideo !== false) args.push('-stream_loop', '-1');
    args.push('-i', ffmpegMediaArg(rawInput, cwd));
    args.push('-i', ffmpegMediaArg(voiceInput, cwd));

    const useBgm = Boolean(bgmInput) && bgmCfg.enabled !== false;
    let bgmIdx = null;
    if (useBgm) {
      if (bgmCfg.loop !== false) args.push('-stream_loop', '-1');
      args.push('-i', ffmpegMediaArg(bgmInput, cwd));
      bgmIdx = 2;
    }
    const productIdx = useBgm ? 3 : 2;
    if (broll) appendBrollInput();

    const vf = buildVideoFilter(preset, {
      captionsAssPath,
      captionsSrtPath,
      cwd,
      trimDuration: Number(edit?.trimDuration) > 0 ? Number(edit.trimDuration) : undefined
    });
    const audioParts = [];
    if (useBgm) {
      const bgmVolume = Number.isFinite(Number(bgmCfg.volume)) ? Number(bgmCfg.volume) : 0.12;
      const amixInputs = Math.max(2, Math.trunc(Number(bgmCfg.amixInputs)) || 2);
      const dropout = Number.isFinite(Number(bgmCfg.dropoutTransition)) ? Number(bgmCfg.dropoutTransition) : 2;
      const voiceChain = loudnorm ? `${loudnorm}[voice]` : 'anull[voice]';
      audioParts.push(
        `[1:a:0]${voiceChain}`,
        `[${bgmIdx}:a:0]volume=${bgmVolume}[bgm]`,
        `[voice][bgm]amix=inputs=${amixInputs}:duration=first:dropout_transition=${dropout}[aout]`
      );
    } else if (loudnorm) {
      audioParts.push(`[1:a:0]${loudnorm}[aout]`);
    } else {
      audioParts.push('[1:a:0]anull[aout]');
    }

    if (broll) {
      const graph = [
        `[0:v:0]${vf}[vbase]`,
        ...brollFilterParts(productIdx),
        ...audioParts
      ].join(';');
      args.push('-filter_complex', graph, '-map', '[vout]', '-map', '[aout]');
    } else {
      args.push('-map', '0:v:0');
      if (useBgm) {
        args.push('-filter_complex', audioParts.join(';'), '-map', '[aout]');
      } else if (loudnorm) {
        args.push('-af', loudnorm, '-map', '1:a:0');
      } else {
        args.push('-map', '1:a:0');
      }
    }
    if (!broll) args.push('-vf', vf);

    args.push(
      '-c:v', encoder,
      ...buildEncoderArgs(preset, encoder),
      '-pix_fmt', preset.video.pixelFormat,
      '-r', String(preset.video.fps)
    );
    args.push(...audioCodecArgs);
    args.push(...tailArgs);
    return args;
  }

  // MODE TANPA voiceover: audio asli dipertahankan / opsional di-mute (fallback bila belum ada voiceover.mp3).
  const editCfg = edit && typeof edit === 'object' ? edit : {};
  const trimStartRaw = Number(editCfg.trimStart);
  const trimStart = Number.isFinite(trimStartRaw) && trimStartRaw > 0 ? trimStartRaw : 0;
  const trimEndRaw = editCfg.trimEnd === undefined || editCfg.trimEnd === null || editCfg.trimEnd === ''
    ? NaN
    : Number(editCfg.trimEnd);
  const trimEnd = Number.isFinite(trimEndRaw) && trimEndRaw > trimStart ? trimEndRaw : null;
  const muteAudio = Boolean(editCfg.muteAudio);
  const keepSourceAudio = !muteAudio && editCfg.sourceHasAudio !== false;
  const useBgm = keepSourceAudio && Boolean(bgmInput) && bgmCfg.enabled !== false;

  if (trimStart > 0) args.push('-ss', String(trimStart));
  args.push('-i', ffmpegMediaArg(rawInput, cwd));
  let bgmIdx = null;
  let silenceIdx = null;
  let nextIdx = 1;
  if (useBgm) {
    if (bgmCfg.loop !== false) args.push('-stream_loop', '-1');
    args.push('-i', ffmpegMediaArg(bgmInput, cwd));
    bgmIdx = nextIdx;
    nextIdx += 1;
  } else if (!keepSourceAudio) {
    args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    silenceIdx = nextIdx;
    nextIdx += 1;
  }
  const productIdx = nextIdx;
  if (broll) appendBrollInput();

  const vf = buildVideoFilter(preset, { captionsAssPath, captionsSrtPath, cwd });
  const audioParts = [];
  if (useBgm) {
    const bgmVolume = Number.isFinite(Number(bgmCfg.volume)) ? Number(bgmCfg.volume) : 0.12;
    const amixInputs = Math.max(2, Math.trunc(Number(bgmCfg.amixInputs)) || 2);
    const dropout = Number.isFinite(Number(bgmCfg.dropoutTransition)) ? Number(bgmCfg.dropoutTransition) : 2;
    const voiceChain = loudnorm ? `${loudnorm}[voice]` : 'anull[voice]';
    audioParts.push(
      `[0:a:0]${voiceChain}`,
      `[${bgmIdx}:a:0]volume=${bgmVolume}[bgm]`,
      `[voice][bgm]amix=inputs=${amixInputs}:duration=first:dropout_transition=${dropout}[aout]`
    );
  } else if (keepSourceAudio) {
    audioParts.push(`[0:a:0]${loudnorm || 'anull'}[aout]`);
  } else {
    audioParts.push(`[${silenceIdx}:a:0]anull[aout]`);
  }

  if (broll) {
    const graph = [
      `[0:v:0]${vf}[vbase]`,
      ...brollFilterParts(productIdx),
      ...audioParts
    ].join(';');
    args.push('-filter_complex', graph, '-map', '[vout]', '-map', '[aout]');
  } else {
    args.push('-map', '0:v:0');
    if (useBgm) {
      args.push('-filter_complex', audioParts.join(';'), '-map', '[aout]');
    } else if (keepSourceAudio) {
      if (loudnorm) args.push('-af', loudnorm);
      args.push('-map', '0:a:0');
    } else {
      args.push('-map', `${silenceIdx}:a:0`);
    }
  }
  if (!broll) args.push('-vf', vf);

  args.push(
    '-c:v', encoder,
    ...buildEncoderArgs(preset, encoder),
    '-pix_fmt', preset.video.pixelFormat,
    '-r', String(preset.video.fps)
  );
  args.push(...audioCodecArgs);
  if (trimEnd !== null) args.push('-t', String(Math.max(0.1, trimEnd - trimStart)));
  if (!keepSourceAudio && preset.processing?.shortest === false) args.push('-shortest');
  args.push(...tailArgs);

  return args;
}

export async function probeDuration(filePath) {
  const ffprobe = resolveFfprobe();
  if (!ffprobe) {
    throw new AppError('ffprobe tidak ditemukan. Pastikan FFmpeg terpasang dan berada di PATH.', {
      code: 'FFPROBE_NOT_FOUND',
      status: 503
    });
  }

  let result;
  try {
    result = await runCommand(ffprobe, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ], { timeoutMs: 30_000 });
  } catch (error) {
    throw new AppError(`Gagal membaca durasi media: ${String(error.stderr || error.message).trim().slice(0, 300)}`, {
      code: 'FFPROBE_FAILED',
      status: 500
    });
  }

  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const duration = Number.parseFloat(lines[lines.length - 1]);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new AppError(`Durasi media tidak valid untuk ${path.basename(filePath)}.`, {
      code: 'FFPROBE_FAILED',
      status: 500
    });
  }
  return duration;
}

export async function probeMedia(filePath) {
  const ffprobe = resolveFfprobe();
  if (!ffprobe) {
    throw new AppError('ffprobe tidak ditemukan.', { code: 'FFPROBE_NOT_FOUND', status: 503 });
  }
  const result = await runCommand(ffprobe, [
    '-v', 'error',
    '-show_format',
    '-show_streams',
    '-of', 'json',
    filePath
  ], { timeoutMs: 30_000 });
  return JSON.parse(result.stdout);
}

export function clearEncoderProbeCache() {
  encoderProbeCache.clear();
}

/**
 * Uji runtime encoder dengan encode singkat (lavfi) sebelum render sesungguhnya.
 * Hasil di-cache per proses agar tidak mengulang probe di setiap render.
 */
export async function probeEncoder({
  preset = loadPreset(),
  encoder,
  ffmpeg = resolveFfmpeg(),
  jobId = null,
  force = false,
  timeoutMs
} = {}) {
  if (!ffmpeg) {
    throw new AppError('FFmpeg tidak ditemukan. Pastikan FFmpeg terpasang dan berada di PATH.', {
      code: 'FFMPEG_NOT_FOUND',
      status: 503
    });
  }
  assertEncoderAllowed(preset, encoder);

  const cacheKey = `${ffmpeg}|${encoder}|${JSON.stringify(preset.encoders[encoder])}|${preset.video?.pixelFormat || 'yuv420p'}`;
  if (!force && encoderProbeCache.has(cacheKey)) return encoderProbeCache.get(cacheKey);

  const startedAt = Date.now();
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.2',
    '-frames:v', '3',
    '-c:v', encoder,
    ...buildEncoderArgs(preset, encoder),
    '-pix_fmt', preset.video?.pixelFormat || 'yuv420p',
    '-an',
    '-f', 'null', '-'
  ];

  let result;
  try {
    await runCommand(ffmpeg, args, {
      timeoutMs: Number(timeoutMs) || Number(preset.encoders.probeTimeoutMs) || 20_000
    });
    result = { encoder, available: true, durationMs: Date.now() - startedAt };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim().slice(0, 300);
    result = { encoder, available: false, durationMs: Date.now() - startedAt, error: detail };
  }

  encoderProbeCache.set(cacheKey, result);
  if (result.available) {
    logger.info('render', `Probe encoder ${encoder}: tersedia (${result.durationMs} ms).`, {
      eventType: 'produce.log', jobId, stage: 'probe', encoder, available: true
    });
  } else {
    logger.warn('render', `Probe encoder ${encoder}: gagal (${result.error}); encoder ini tidak dipakai.`, {
      eventType: 'produce.log', jobId, stage: 'probe', encoder, available: false, error: result.error
    });
  }
  events.publish('render.encoder.probe', { jobId, ...result });
  return result;
}

/**
 * Deteksi encoder dinamis: uji runtime h264_nvenc dulu, fallback otomatis libx264.
 */
export async function detectEncoders(preset, {
  preferredEncoder = env.preferredEncoder,
  ffmpeg = resolveFfmpeg(),
  jobId = null,
  forceProbe = false
} = {}) {
  const primary = preferredEncoder && typeof preset.encoders[preferredEncoder] === 'object'
    ? preferredEncoder
    : preset.encoders.preferred;
  const fallback = preset.encoders.fallback;
  const order = [...new Set([primary, fallback])]
    .filter((name) => name && typeof preset.encoders[name] === 'object');

  if (!order.length) {
    throw new AppError('Tidak ada encoder valid di preset FFmpeg.', { code: 'PRESET_INVALID', status: 500 });
  }

  const probes = [];
  const dynamicProbe = preset.processing?.dynamicEncoderProbe !== false;
  for (const encoder of order) {
    if (!dynamicProbe) {
      probes.push({ encoder, available: true, skipped: true, durationMs: 0 });
      continue;
    }
    probes.push(await probeEncoder({ preset, encoder, ffmpeg, jobId, force: forceProbe }));
  }

  const available = new Set(probes.filter((probe) => probe.available).map((probe) => probe.encoder));
  const encoders = order.filter((encoder) => available.has(encoder));
  if (!encoders.length) {
    throw new AppError(`Tidak ada encoder yang lolos uji runtime (${order.join(', ')}). Periksa driver NVIDIA/FFmpeg.`, {
      code: 'ENCODER_UNAVAILABLE',
      status: 500,
      details: { probes }
    });
  }
  return { encoders, probes, primary, fallback };
}

/**
 * Pilih subtitle untuk di-burn: prioritas .ass lalu .srt sesuai preset.subtitle.priority.
 */
export function resolveSubtitleInput(preset, cwd, { captionsAssPath, captionsSrtPath } = {}) {
  const sub = preset?.subtitle || {};
  if (sub.burnIn === false) return null;

  const assRaw = captionsAssPath !== undefined ? captionsAssPath : (sub.assFile || preset?.output?.captionsAssFile);
  const srtRaw = captionsSrtPath !== undefined ? captionsSrtPath : (sub.srtFile || preset?.output?.captionsSrtFile);
  const priority = Array.isArray(sub.priority) && sub.priority.length
    ? sub.priority.map((item) => String(item).toLowerCase())
    : ['ass', 'srt'];

  for (const kind of priority) {
    const raw = kind === 'ass' ? assRaw : kind === 'srt' ? srtRaw : null;
    if (!raw) continue;
    const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd, raw);
    try {
      if (fs.statSync(abs).isFile()) {
        const relative = path.relative(cwd, abs);
        const inside = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
        return { type: kind, abs, arg: inside ? toPosix(relative) : toPosix(abs) };
      }
    } catch {
      // coba kandidat berikutnya
    }
  }
  return null;
}

async function renderVideoInternal({
  jobId = null,
  jobDir,
  rawInput,
  voiceInput,
  captionsAssPath,
  captionsSrtPath,
  outputPath = 'final/ready_to_upload.mp4',
  preset = loadPreset(),
  preferredEncoder = env.preferredEncoder,
  edit = {},
  onAttempt,
  onStart,
  forceProbe = false
} = {}) {
  const cwd = path.resolve(jobDir || '');
  if (!jobDir || !fs.existsSync(cwd)) {
    throw new AppError(`Folder job tidak ditemukan: ${cwd}`, { code: 'JOB_DIR_NOT_FOUND', status: 500 });
  }

  const outputRel = outputPath || preset.output?.finalFile || 'final/ready_to_upload.mp4';
  const outputAbs = path.resolve(cwd, outputRel);
  if (!isPathInside(outputAbs, cwd)) {
    throw new AppError('Output render keluar dari folder job.', { code: 'UNSAFE_PATH', status: 500 });
  }

  const rawAbs = path.isAbsolute(rawInput) ? rawInput : path.resolve(cwd, rawInput);
  let voiceAbs = voiceInput ? (path.isAbsolute(voiceInput) ? voiceInput : path.resolve(cwd, voiceInput)) : null;
  // Alur produksi: otomatis pakai assets/voiceover.mp3 di folder job bila ada
  // sehingga audio asli video sumber dibuang 100% dan diganti voiceover ElevenLabs.
  if (!voiceAbs) {
    const autoVoiceRel = preset.output?.voiceoverFile || 'assets/voiceover.mp3';
    const autoVoiceAbs = path.resolve(cwd, autoVoiceRel);
    try {
      if (isPathInside(autoVoiceAbs, cwd) && fs.statSync(autoVoiceAbs).isFile() && fs.statSync(autoVoiceAbs).size > 0) {
        voiceAbs = autoVoiceAbs;
      }
    } catch {
      // voiceover belum tersedia -> fallback mode audio sumber
    }
  }
  const legacyVoiceMode = Boolean(voiceAbs);

  const requiredAssets = [['video mentah', rawAbs]];
  if (voiceAbs) requiredAssets.push(['voiceover', voiceAbs]);
  for (const [label, file] of requiredAssets) {
    if (!file || !fs.existsSync(file)) {
      throw new AppError(`File ${label} tidak ditemukan: ${file || '(kosong)'}`, { code: 'ASSET_NOT_FOUND', status: 500 });
    }
  }

  const subtitle = resolveSubtitleInput(preset, cwd, { captionsAssPath, captionsSrtPath });
  if (!subtitle && preset.subtitle?.burnIn !== false && legacyVoiceMode) {
    throw new AppError('File subtitle tidak ditemukan (prioritas assets/captions.ass lalu assets/captions.srt). Jalankan langkah script terlebih dahulu.', {
      code: 'CAPTIONS_NOT_FOUND',
      status: 422
    });
  }

  const editCfg = edit && typeof edit === 'object' ? edit : {};
  const trimStart = Number.isFinite(Number(editCfg.trimStart)) && Number(editCfg.trimStart) > 0 ? Number(editCfg.trimStart) : 0;
  const trimEndRaw = editCfg.trimEnd === undefined || editCfg.trimEnd === null || editCfg.trimEnd === '' ? NaN : Number(editCfg.trimEnd);
  const muteAudio = Boolean(editCfg.muteAudio);

  let sourceHasAudio = true;
  if (!legacyVoiceMode) {
    try {
      const rawProbe = await probeMedia(rawAbs);
      sourceHasAudio = Array.isArray(rawProbe?.streams)
        ? rawProbe.streams.some((stream) => stream?.codec_type === 'audio')
        : true;
    } catch {
      sourceHasAudio = true;
    }
  }

  // BGM opsional: hanya dipakai jika file ada di dalam folder job.
  const bgmCfg = preset.audio?.bgm || {};
  let bgmArg = null;
  if (bgmCfg.enabled && bgmCfg.file) {
    const bgmAbs = path.resolve(cwd, bgmCfg.file);
    if (isPathInside(bgmAbs, cwd) && fs.existsSync(bgmAbs) && fs.statSync(bgmAbs).isFile()) {
      bgmArg = toPosix(path.relative(cwd, bgmAbs));
    }
  }

  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg) {
    throw new AppError('FFmpeg tidak ditemukan. Pastikan FFmpeg terpasang dan berada di PATH.', {
      code: 'FFMPEG_NOT_FOUND',
      status: 503
    });
  }

  const renderTask = createProgress({
    jobId,
    step: 'render',
    label: 'Render Video Final (FFmpeg)',
    estimatedMs: 25_000,
    autoTick: false,
    stage: 'probe',
    detail: 'Mendeteksi encoder GPU (h264_nvenc → fallback libx264)...'
  });

  try {
    onStart?.({ jobId });
  } catch {
    // callback event tidak boleh menggagalkan render
  }

  let detection;
  try {
    detection = await detectEncoders(preset, { preferredEncoder, ffmpeg, jobId, forceProbe });
  } catch (error) {
    renderTask.fail(error);
    throw error;
  }
  const encoders = detection.encoders;
  renderTask.update(4, {
    stage: 'probe',
    detail: `Encoder siap: ${encoders.join(' → ')}`
  });

  ensureDir(path.dirname(outputAbs));
  const extension = preset.container?.format || 'mp4';
  const tempAbs = path.join(path.dirname(outputAbs), `.render-${process.pid}-${Date.now()}.${extension}`);

  // Durasi mentah dicek dulu via ffprobe: trim_end_seconds (default 3.5 dtk) memangkas
  // outro/watermark kanal sumber di akhir video, kecuali job mengisi trimEnd sendiri.
  let rawDuration = 0;
  try {
    rawDuration = await probeDuration(rawAbs);
  } catch {
    rawDuration = 0;
  }
  let voiceDuration = 0;
  if (legacyVoiceMode) {
    try {
      voiceDuration = await probeDuration(voiceAbs);
    } catch {
      voiceDuration = 0;
    }
  }
  const trimTail = resolveTrimEndSeconds(preset, editCfg);
  let effectiveEnd = rawDuration;
  let trimActive = false;
  if (Number.isFinite(trimEndRaw) && trimEndRaw > trimStart) {
    effectiveEnd = rawDuration > 0 ? Math.min(rawDuration, trimEndRaw) : trimEndRaw;
    trimActive = rawDuration > 0 ? effectiveEnd < rawDuration - 0.02 : true;
  } else if (rawDuration > 0 && trimTail > 0 && rawDuration > trimTail + 1) {
    effectiveEnd = Math.max(0.1, rawDuration - trimTail);
    trimActive = true;
  }
  const trimEnd = rawDuration > 0
    ? (trimActive ? effectiveEnd : rawDuration)
    : (Number.isFinite(trimEndRaw) && trimEndRaw > trimStart ? trimEndRaw : null);
  const trimDuration = trimActive && effectiveEnd > trimStart ? Math.max(0.1, effectiveEnd - trimStart) : null;

  let targetDuration = 0;
  if (legacyVoiceMode) {
    targetDuration = voiceDuration > 0 ? voiceDuration : (trimDuration || 0);
    if (trimDuration && targetDuration > trimDuration) targetDuration = trimDuration;
  } else {
    const end = trimEnd ?? rawDuration;
    targetDuration = end > trimStart ? Math.max(0.1, end - trimStart) : 0;
  }

  // B-Roll produk: assets/product_broll.<mp4|jpg|...> tampil di 5 detik terakhir (CTA).
  const brollFile = findProductBroll(cwd, preset);
  const brollSeconds = Math.max(0.5, Number(preset.product_broll?.duration_seconds) || 5);
  const productBroll = brollFile ? {
    rel: brollFile.rel,
    abs: brollFile.abs,
    isImage: brollFile.isImage,
    duration: brollSeconds,
    start: Math.max(0, targetDuration - brollSeconds)
  } : null;

  const captionsAssRel = subtitle?.type === 'ass' ? subtitle.arg : undefined;
  const captionsSrtRel = subtitle?.type === 'srt' ? subtitle.arg : undefined;
  const attempts = [];

  const usingVoiceover = legacyVoiceMode;
  const sourceAudioKept = !usingVoiceover && !muteAudio && sourceHasAudio;

  for (const encoder of encoders) {
    fs.rmSync(tempAbs, { force: true });
    const args = buildFfmpegArgs({
      preset,
      cwd,
      rawInput: rawAbs,
      voiceInput: voiceAbs,
      captionsAssPath: captionsAssRel,
      captionsSrtPath: captionsSrtRel,
      bgmInput: bgmArg,
      outputPath: tempAbs,
      encoder,
      edit: {
        trimStart,
        trimEnd,
        trimDuration,
        muteAudio,
        sourceHasAudio
      },
      productBroll
    });
    // -progress pipe:1 untuk event SSE real-time (argumen output tetap di akhir).
    const outputArg = args.pop();
    args.push('-progress', 'pipe:1', '-nostats', outputArg);

    const startedAt = Date.now();
    let currentSeconds = 0;
    let lastProgressAt = 0;
    let lastPercent = -1;

    logger.info('render', `Render ${encoder} mulai (${legacyVoiceMode ? `mode voiceover (audio asli sumber dibuang -an, ganti voiceover ${voiceDuration.toFixed(2)} dtk)` : `mode edit tanpa voiceover${trimStart > 0 ? `, trim ${trimStart}-${trimEnd ?? 'akhir'} dtk` : ''}${muteAudio || !sourceHasAudio ? ', audio dibisukan' : ', audio asli dipertahankan'}`}${trimActive ? `, trim akhir sumber ${trimEnd?.toFixed(2)} dtk (buang ${trimTail} dtk)` : ''}; subtitle: ${subtitle ? subtitle.type : 'tidak ada'}${bgmArg ? `, BGM: ${bgmArg}` : ''}${productBroll ? `, B-Roll produk: ${productBroll.rel} mulai ${productBroll.start.toFixed(2)} dtk` : ''}).`, {
      eventType: 'produce.log', jobId, stage: 'render', encoder, subtitle: subtitle?.type || null, bgm: bgmArg,
      voiceover: legacyVoiceMode ? true : false, productBroll: productBroll?.rel || null, trimEnd: trimActive ? trimEnd : null
    });

    try {
      await runCommand(ffmpeg, args, {
        cwd,
        timeoutMs: RENDER_TIMEOUT_MS,
        onLine: ({ stream, line }) => {
          if (stream === 'stdout') {
            const match = /^([a-z_]+)=(.*)$/i.exec(line);
            if (!match) return;
            const [, key, value] = match;
            if (key === 'out_time_us' || key === 'out_time_ms') {
              const micros = Number(value);
              if (Number.isFinite(micros) && micros >= 0) currentSeconds = micros / 1_000_000;
              return;
            }
            if (key !== 'progress') return;
            const now = Date.now();
            const percent = targetDuration > 0
              ? Math.min(100, Math.round((currentSeconds / targetDuration) * 1000) / 10)
              : null;
            const shouldEmit = value === 'end'
              || percent === null
              || percent >= 100
              || percent - lastPercent >= 2
              || now - lastProgressAt >= 1500;
            if (!shouldEmit) return;
            lastProgressAt = now;
            if (percent !== null) lastPercent = percent;
            const elapsedMs = now - startedAt;
            const etaSeconds = percent !== null && percent > 0
              ? Math.max(0, percent >= 100 ? 0 : (elapsedMs * (100 - percent)) / (percent * 1000))
              : null;
            const etaAt = etaSeconds === null ? null : new Date(now + etaSeconds * 1000).toISOString();
            events.publish('render.progress', {
              jobId,
              encoder,
              percent,
              seconds: Math.round(currentSeconds * 100) / 100,
              totalSeconds: Math.round(targetDuration * 100) / 100,
              elapsedMs,
              etaSeconds: etaSeconds === null ? null : Math.round(etaSeconds * 10) / 10,
              etaAt
            });
            if (percent !== null) {
              renderTask.update(Math.max(4, Math.min(99, percent)), {
                stage: 'encode',
                detail: `${encoder} · ${currentSeconds.toFixed(1)} / ${targetDuration.toFixed(1)} dtk${productBroll ? ' · overlay B-roll CTA' : ''}`,
                etaSeconds
              });
            }
            return;
          }

          const text = String(line).trim();
          if (text) {
            logger.warn('render', `[ffmpeg:${encoder}] ${text.slice(0, 400)}`, {
              eventType: 'produce.log', jobId, stage: 'render', encoder
            });
          }
        }
      });

      const stat = fs.statSync(tempAbs);
      if (!stat.size) throw new Error('File hasil render kosong.');

      fs.rmSync(outputAbs, { force: true });
      fs.renameSync(tempAbs, outputAbs);

      const attempt = {
        encoder,
        ok: true,
        durationMs: Date.now() - startedAt
      };
      attempts.push(attempt);
      onAttempt?.(attempt);
      logger.info('render', `Render ${encoder} selesai: ${(Number(stat.size) / (1024 * 1024)).toFixed(2)} MB dalam ${(attempt.durationMs / 1000).toFixed(1)} dtk.`, {
        eventType: 'produce.log', jobId, stage: 'render', encoder, sizeBytes: stat.size, durationMs: attempt.durationMs
      });
      renderTask.complete(`${encoder} selesai · ${(Number(stat.size) / (1024 * 1024)).toFixed(2)} MB · ${(attempt.durationMs / 1000).toFixed(1)} dtk`);

      return {
        outputPath: outputAbs,
        encoder,
        attempts,
        probes: detection.probes,
        durationMs: attempt.durationMs,
        sizeBytes: stat.size,
        subtitle: subtitle ? { type: subtitle.type, path: path.relative(cwd, subtitle.abs).replace(/\\/g, '/') } : null,
        bgm: bgmArg,
        targetDuration,
        voiceover: legacyVoiceMode
          ? { path: path.relative(cwd, voiceAbs).replace(/\\/g, '/'), durationSeconds: voiceDuration }
          : null,
        productBroll: productBroll
          ? { path: productBroll.rel, type: productBroll.isImage ? 'image' : 'video', start: productBroll.start, duration: brollSeconds }
          : null,
        trim: { requestedEnd: trimActive ? trimEnd : null, tailSeconds: trimTail, trimActive },
        edit: legacyVoiceMode
          ? { mode: 'voiceover', trimStart, trimEnd, trimActive, muteAudio, sourceHasAudio, keepSourceAudio: false }
          : { mode: 'source-audio', trimStart, trimEnd, trimActive, muteAudio, sourceHasAudio, keepSourceAudio: !muteAudio && sourceHasAudio }
      };
    } catch (error) {
      const stderr = String(error?.stderr || error?.message || error).trim();
      const attempt = {
        encoder,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: stderr.slice(0, 600)
      };
      attempts.push(attempt);
      onAttempt?.(attempt);
      logger.warn('render', `Render ${encoder} gagal, mencoba encoder berikutnya bila ada: ${attempt.error.split(/\r?\n/).pop()}`, {
        eventType: 'produce.log', jobId, stage: 'render', encoder, durationMs: attempt.durationMs
      });
      renderTask.stage('retry', { detail: `${encoder} gagal; mencoba fallback berikutnya...` });
      fs.rmSync(tempAbs, { force: true });
    }
  }

  renderTask.fail(`Render FFmpeg gagal dengan encoder: ${encoders.join(', ')}.`);
  throw new AppError(`Render FFmpeg gagal dengan encoder: ${encoders.join(', ')}.`, {
    code: 'RENDER_FAILED',
    status: 500,
    details: { attempts, probes: detection.probes }
  });
}

/**
 * Render video final melalui antrean serial (MAX_CONCURRENT_RENDERS=1).
 * Semua pemanggil (endpoint modular maupun pipeline penuh) otomatis antre.
 */
export async function renderVideo(options = {}) {
  const jobId = options.jobId || 'render';
  return renderQueue.enqueue(jobId, () => renderVideoInternal(options));
}
