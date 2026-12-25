import crypto from 'node:crypto';
import fs from 'node:fs';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

/**
 * Modul 3 - Konfigurasi jadwal tayang & catch-up anti-spam.
 *
 * - config/schedule.json berisi jam tayang pilihan (timeSlots), hari aktif,
 *   dan aturan catch-up (jeda acak 15-30 menit saat laptop baru menyala /
 *   antrean kosong dan jam tayang masih jauh).
 * - Semua perhitungan slot memakai zona waktu di config (default Asia/Jakarta)
 *   sehingga hasil tidak bergantung pada zona waktu mesin.
 * - Fungsi murni (computeNextScheduleSlot) dapat diuji dengan `now` dan `random` tetap.
 */

export const DAY_KEYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);

export const DEFAULT_PLATFORMS = Object.freeze([
  Object.freeze({ id: 'tiktok_affiliate', label: 'TikTok Affiliate' }),
  Object.freeze({ id: 'ig_reels', label: 'IG Reels' }),
  Object.freeze({ id: 'youtube_shorts', label: 'YouTube Shorts' }),
  Object.freeze({ id: 'fb_pro', label: 'FB Pro' })
]);

const PLATFORM_ALIASES = Object.freeze({
  tiktok: 'tiktok_affiliate',
  tiktok_affiliate: 'tiktok_affiliate',
  tiktokshop: 'tiktok_affiliate',
  'tiktok shop': 'tiktok_affiliate',
  'tiktok affiliate': 'tiktok_affiliate',
  tt: 'tiktok_affiliate',
  ig: 'ig_reels',
  ig_reels: 'ig_reels',
  instagram: 'ig_reels',
  reels: 'ig_reels',
  'ig reels': 'ig_reels',
  instagram_reels: 'ig_reels',
  youtube: 'youtube_shorts',
  youtube_shorts: 'youtube_shorts',
  yt: 'youtube_shorts',
  shorts: 'youtube_shorts',
  'youtube shorts': 'youtube_shorts',
  fb: 'fb_pro',
  facebook: 'fb_pro',
  fb_pro: 'fb_pro',
  'fb pro': 'fb_pro',
  facebook_pro: 'fb_pro'
});

const DEFAULT_CATCH_UP = Object.freeze({
  enabled: true,
  minGapMinutes: 15,
  maxGapMinutes: 30,
  startDelayMinutes: 5,
  triggerIfNextSlotFartherThanMinutes: 60,
  maxItemsPerWindow: 4
});

const DEFAULT_SCHEDULE = Object.freeze({
  version: 1,
  enabled: true,
  timezone: 'Asia/Jakarta',
  timeSlots: Object.freeze(['07:00', '11:30', '16:30', '20:00']),
  activeDays: Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
  minLeadMinutes: 2,
  catchUp: DEFAULT_CATCH_UP,
  defaultPlatforms: Object.freeze(['tiktok_affiliate', 'ig_reels', 'youtube_shorts']),
  platforms: DEFAULT_PLATFORMS
});

// ---------------------------------------------------------------------------
// Util angka & validasi
// ---------------------------------------------------------------------------
function clampInt(value, fallback, { min, max }) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function normalizeTimeSlot(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function normalizeDay(value) {
  const raw = String(value ?? '').trim().toLowerCase().slice(0, 3);
  return DAY_KEYS.includes(raw) ? raw : null;
}

function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function normalizeCatalog(input) {
  if (!Array.isArray(input)) return DEFAULT_PLATFORMS.map((item) => ({ ...item }));
  const seen = new Set();
  const catalog = [];
  for (const item of input) {
    const id = String(item?.id ?? '').trim().toLowerCase();
    const label = String(item?.label ?? '').trim() || id;
    if (!id || seen.has(id) || !/^[a-z0-9_]+$/.test(id)) continue;
    seen.add(id);
    catalog.push({ id, label });
  }
  return catalog.length ? catalog : DEFAULT_PLATFORMS.map((item) => ({ ...item }));
}

/**
 * Normalisasi daftar platform target ke id kanonik (tiktok_affiliate, ig_reels,
 * youtube_shorts, fb_pro). Menerima array/string dipisah koma dan alias umum.
 */
export function normalizePlatforms(input, { fallback = [], strict = false, catalog = DEFAULT_PLATFORMS } = {}) {
  const platformCatalog = normalizeCatalog(catalog);
  const canonicalIds = new Set(platformCatalog.map((item) => item.id));
  const labelToId = new Map(platformCatalog.map((item) => [item.label.toLowerCase(), item.id]));

  const resolveOne = (raw) => {
    const key = String(raw ?? '').trim().toLowerCase();
    if (!key) return null;
    if (canonicalIds.has(key)) return key;
    if (labelToId.has(key)) return labelToId.get(key);
    const alias = PLATFORM_ALIASES[key];
    if (alias && canonicalIds.has(alias)) return alias;
    return null;
  };

  const source = input === undefined || input === null
    ? fallback
    : (Array.isArray(input) ? input : String(input).split(','));

  const result = [];
  const invalid = [];
  for (const item of Array.isArray(source) ? source : [source]) {
    if (item === undefined || item === null || String(item).trim() === '') continue;
    const resolved = resolveOne(item);
    if (!resolved) {
      invalid.push(String(item));
      continue;
    }
    if (!result.includes(resolved)) result.push(resolved);
  }

  if (invalid.length && strict) {
    throw new AppError(
      `Platform target tidak dikenal: ${invalid.join(', ')}. Pilihan yang tersedia: ${platformCatalog.map((item) => item.id).join(', ')}.`,
      { code: 'INVALID_PLATFORM', status: 400, details: { invalid, available: platformCatalog } }
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Konfigurasi
// ---------------------------------------------------------------------------
function normalizeCatchUp(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const minGapMinutes = clampInt(raw.minGapMinutes, DEFAULT_CATCH_UP.minGapMinutes, { min: 1, max: 240 });
  const maxGapMinutes = clampInt(raw.maxGapMinutes, DEFAULT_CATCH_UP.maxGapMinutes, { min: minGapMinutes, max: 480 });
  return {
    enabled: raw.enabled !== false,
    minGapMinutes,
    maxGapMinutes: Math.max(minGapMinutes, maxGapMinutes),
    startDelayMinutes: clampInt(raw.startDelayMinutes, DEFAULT_CATCH_UP.startDelayMinutes, { min: 0, max: 180 }),
    triggerIfNextSlotFartherThanMinutes: clampInt(
      raw.triggerIfNextSlotFartherThanMinutes,
      DEFAULT_CATCH_UP.triggerIfNextSlotFartherThanMinutes,
      { min: 0, max: 24 * 60 }
    ),
    maxItemsPerWindow: clampInt(raw.maxItemsPerWindow, DEFAULT_CATCH_UP.maxItemsPerWindow, { min: 1, max: 50 })
  };
}

/**
 * Baca config/schedule.json. Tidak pernah melempar error: bila file rusak/hilang,
 * dipakai nilai default dan alasannya dicatat di `warnings`.
 */
export function loadScheduleConfig(filePath = env.scheduleConfigPath) {
  const warnings = [];
  let parsed = null;

  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warnings.push(`Isi ${filePath} bukan objek JSON; memakai jadwal default.`);
      parsed = null;
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      warnings.push(`File jadwal ${filePath} tidak ditemukan; memakai jadwal default.`);
    } else {
      warnings.push(`Gagal membaca ${filePath} (${error.message}); memakai jadwal default.`);
    }
  }

  const source = parsed || {};
  const timeZone = String(source.timezone || DEFAULT_SCHEDULE.timezone).trim();
  if (!isValidTimeZone(timeZone)) {
    warnings.push(`timezone "${timeZone}" tidak valid; memakai ${DEFAULT_SCHEDULE.timezone}.`);
  }
  const timezone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_SCHEDULE.timezone;

  const timeSlotsRaw = Array.isArray(source.timeSlots) ? source.timeSlots : DEFAULT_SCHEDULE.timeSlots;
  const timeSlots = [...new Set(timeSlotsRaw.map(normalizeTimeSlot).filter(Boolean))].sort();
  if (!timeSlots.length) {
    warnings.push('timeSlots kosong/tidak valid; memakai jam tayang default.');
    timeSlots.push(...DEFAULT_SCHEDULE.timeSlots);
  }

  const daysRaw = Array.isArray(source.activeDays) ? source.activeDays : DEFAULT_SCHEDULE.activeDays;
  const activeDays = [...new Set(daysRaw.map(normalizeDay).filter(Boolean))];
  if (!activeDays.length) {
    warnings.push('activeDays kosong/tidak valid; memakai semua hari.');
    activeDays.push(...DEFAULT_SCHEDULE.activeDays);
  }

  const platforms = normalizeCatalog(source.platforms);
  const defaultPlatforms = normalizePlatforms(source.defaultPlatforms, {
    fallback: DEFAULT_SCHEDULE.defaultPlatforms,
    catalog: platforms
  });
  if (!defaultPlatforms.length) defaultPlatforms.push(...DEFAULT_SCHEDULE.defaultPlatforms);

  return {
    version: clampInt(source.version, 1, { min: 1, max: 99 }),
    enabled: source.enabled !== false,
    timezone,
    timeSlots,
    activeDays,
    minLeadMinutes: clampInt(source.minLeadMinutes, DEFAULT_SCHEDULE.minLeadMinutes, { min: 0, max: 120 }),
    catchUp: normalizeCatchUp(source.catchUp),
    defaultPlatforms,
    platforms,
    sourcePath: filePath,
    warnings
  };
}

// ---------------------------------------------------------------------------
// Zona waktu helpers
// ---------------------------------------------------------------------------
function zonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const weekday = DAY_KEYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return { year, month, day, hour, minute, second, weekday };
}

function timeZoneOffsetMs(date, timeZone) {
  const wholeSecond = Math.floor(date.getTime() / 1000) * 1000;
  const p = zonedParts(new Date(wholeSecond), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wholeSecond;
}

/** Konversi tanggal+jam lokal zona waktu tertentu menjadi epoch UTC (ms). */
function zonedDateTimeToUtc({ year, month, day, hour, minute }, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offset1 = timeZoneOffsetMs(new Date(guess), timeZone);
  let timestamp = guess - offset1;
  const offset2 = timeZoneOffsetMs(new Date(timestamp), timeZone);
  if (offset2 !== offset1) timestamp = guess - offset2;
  return timestamp;
}

function formatInTimeZone(timestampMs, timeZone) {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(timestampMs));
}

function ceilToMinute(timestampMs) {
  return Math.ceil(timestampMs / 60_000) * 60_000;
}

function buildPreferredSlots({ nowMs, config, horizonDays = 21, limit = 320 }) {
  const slots = [];
  const today = zonedParts(new Date(nowMs), config.timezone);
  for (let offset = 0; offset <= horizonDays && slots.length < limit; offset += 1) {
    const dayDate = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const weekday = DAY_KEYS[dayDate.getUTCDay()];
    if (!config.activeDays.includes(weekday)) continue;
    const year = dayDate.getUTCFullYear();
    const month = dayDate.getUTCMonth() + 1;
    const day = dayDate.getUTCDate();
    for (const slot of config.timeSlots) {
      const [hour, minute] = slot.split(':').map(Number);
      const timestamp = zonedDateTimeToUtc({ year, month, day, hour, minute }, config.timezone);
      if (timestamp > nowMs) slots.push(timestamp);
    }
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Inti penjadwalan
// ---------------------------------------------------------------------------
/**
 * Hitung slot jadwal berikutnya.
 *
 * Urutan keputusan:
 * 1. Lanjutkan catch-up run yang sedang aktif (jeda acak minGap..maxGap dari slot
 *    terakhir, maksimal `catchUp.maxItemsPerWindow` item sebelum jam tayang pilihan).
 * 2. Bila antrean kosong/tidak ada jadwal mendatang dan jam tayang pilihan masih
 *    lebih jauh dari `triggerIfNextSlotFartherThanMinutes`, mulai catch-up run baru
 *    (mulai `startDelayMinutes` dari sekarang).
 * 3. Selain itu pakai jam tayang pilihan berikutnya yang belum terpakai dan
 *    berjarak minimal `minGapMinutes` dari jadwal terakhir.
 *
 * @param {object} options
 * @param {object} [options.config] hasil loadScheduleConfig()
 * @param {Date|string|number} [options.now]
 * @param {Array<object>} [options.jobs] daftar job (status SCHEDULED dipakai sebagai jadwal yang sudah ada)
 * @param {() => number} [options.random] sumber acak 0..1 (untuk test)
 * @param {() => string} [options.runIdFactory]
 */
export function computeNextScheduleSlot({
  config = loadScheduleConfig(),
  now = new Date(),
  jobs = [],
  random = Math.random,
  runIdFactory
} = {}) {
  const cfg = config;
  const catchUp = cfg.catchUp;
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new AppError('Waktu acuan penjadwalan tidak valid.', { code: 'INVALID_SCHEDULE_TIME', status: 400 });
  }

  const minGapMs = catchUp.minGapMinutes * 60_000;
  const maxGapMs = Math.max(minGapMs, catchUp.maxGapMinutes * 60_000);
  const separationMs = catchUp.enabled ? minGapMs : 0;
  const leadMs = Math.max(0, cfg.minLeadMinutes) * 60_000;
  const earliestMs = nowMs + leadMs;
  const iso = (ms) => new Date(ms).toISOString();
  const fmt = (ms) => formatInTimeZone(ms, cfg.timezone);

  const randomGap = () => {
    const minMinutes = catchUp.minGapMinutes;
    const maxMinutes = Math.max(minMinutes, catchUp.maxGapMinutes);
    const r = Math.min(Math.max(Number(random()) || 0, 0), 0.9999999);
    const minutes = minMinutes + Math.floor(r * (maxMinutes - minMinutes + 1));
    return Math.min(maxGapMs, Math.max(minGapMs, minutes * 60_000));
  };
  const gapMinutesOf = (ms) => Math.round(ms / 60_000);

  const scheduled = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && job.status === 'SCHEDULED')
    .map((job) => ({ ms: Date.parse(job.schedule_at || ''), job }))
    .filter((item) => Number.isFinite(item.ms) && item.ms > 0);

  const future = scheduled.filter((item) => item.ms > nowMs).sort((a, b) => a.ms - b.ms);
  const lastFutureMs = future.length ? future[future.length - 1].ms : 0;
  const occupiedMinutes = new Set(future.map((item) => Math.floor(item.ms / 60_000)));

  const preferred = buildPreferredSlots({ nowMs, config: cfg });
  const hardNextPreferred = preferred.find((timestamp) => timestamp > earliestMs) ?? null;
  // Jam tayang pilihan berikutnya yang belum terpakai, tetap setelah jadwal terakhir
  // dan berjarak minimal `separationMs` (anti-spam untuk jadwal manual yang berdekatan).
  const nextFreePreferred = preferred.find((timestamp) => (
    timestamp > earliestMs
    && timestamp >= lastFutureMs + separationMs
    && !occupiedMinutes.has(Math.floor(timestamp / 60_000))
  )) ?? null;

  const makeFallbackPreferred = () => {
    const target = nextFreePreferred ?? ceilToMinute(Math.max(earliestMs, lastFutureMs + Math.max(separationMs, 60_000)));
    return {
      scheduleAt: iso(target),
      mode: 'slot',
      runId: null,
      gapMinutes: null,
      nextPreferredAt: hardNextPreferred ? iso(hardNextPreferred) : null,
      reason: nextFreePreferred
        ? `Jam tayang pilihan ${fmt(target)} (${cfg.timezone}).`
        : `Tidak ada jam tayang kosong dalam ${cfg.timezone === 'Asia/Jakarta' ? '21' : 'beberapa'} hari ke depan; memakai slot setelah jadwal terakhir (${fmt(target)}).`
    };
  };

  if (!catchUp.enabled) return makeFallbackPreferred();

  // 1) Catch-up run yang masih berjalan: job SCHEDULED mendatang ber-mode catch-up
  //    yang jadwalnya masih sebelum jam tayang pilihan berikutnya.
  const upcomingCatchUps = future.filter((item) => (
    item.job.schedule_mode === 'catch-up'
    && item.job.schedule_run_id
    && (hardNextPreferred === null || item.ms < hardNextPreferred)
  ));

  if (upcomingCatchUps.length) {
    const latest = upcomingCatchUps[upcomingCatchUps.length - 1];
    const runId = String(latest.job.schedule_run_id);
    const countInRun = upcomingCatchUps.filter((item) => String(item.job.schedule_run_id) === runId).length;

    if (countInRun < catchUp.maxItemsPerWindow && hardNextPreferred !== null) {
      const gapMs = randomGap();
      const baseMs = Math.max(latest.ms, lastFutureMs);
      const slot = Math.max(ceilToMinute(baseMs + gapMs), ceilToMinute(nowMs + leadMs));
      if (slot + minGapMs <= hardNextPreferred) {
        return {
          scheduleAt: iso(slot),
          mode: 'catch-up',
          runId,
          gapMinutes: gapMinutesOf(gapMs),
          nextPreferredAt: iso(hardNextPreferred),
          reason: `Lanjutan catch-up (jeda ${gapMinutesOf(gapMs)} menit) sebelum jam tayang ${fmt(hardNextPreferred)}.`
        };
      }
    }
    // Run penuh atau tidak ada cukup ruang sebelum jam tayang -> kembali ke jam tayang pilihan.
    return makeFallbackPreferred();
  }

  // 2) Mulai catch-up run baru bila jam tayang pilihan masih cukup jauh.
  const triggerMs = catchUp.triggerIfNextSlotFartherThanMinutes * 60_000;
  const hardDistanceMs = hardNextPreferred === null ? Infinity : hardNextPreferred - nowMs;
  const freeDistanceMs = nextFreePreferred === null ? Infinity : nextFreePreferred - nowMs;
  const canStartCatchUp = hardNextPreferred !== null
    && hardDistanceMs > triggerMs
    && freeDistanceMs > triggerMs;

  if (canStartCatchUp) {
    let startMs = ceilToMinute(nowMs + Math.max(0, catchUp.startDelayMinutes) * 60_000);
    if (lastFutureMs > 0) {
      startMs = Math.max(startMs, ceilToMinute(lastFutureMs + randomGap()));
    }
    if (startMs + minGapMs <= hardNextPreferred) {
      const runId = runIdFactory ? String(runIdFactory()) : `cu-${crypto.randomUUID().slice(0, 8)}`;
      return {
        scheduleAt: iso(startMs),
        mode: 'catch-up',
        runId,
        gapMinutes: null,
        nextPreferredAt: iso(hardNextPreferred),
        reason: `Catch-up setelah idle: mulai ${fmt(startMs)} (${catchUp.startDelayMinutes} menit dari sekarang), jeda antar-unggah ${catchUp.minGapMinutes}-${catchUp.maxGapMinutes} menit, maksimal ${catchUp.maxItemsPerWindow} item sebelum jam tayang ${fmt(hardNextPreferred)}.`
      };
    }
  }

  // 3) Jam tayang pilihan berikutnya.
  return makeFallbackPreferred();
}

export const scheduler = {
  DAY_KEYS,
  DEFAULT_PLATFORMS,
  normalizeTimeSlot,
  normalizePlatforms,
  loadScheduleConfig,
  computeNextScheduleSlot
};

export default scheduler;
