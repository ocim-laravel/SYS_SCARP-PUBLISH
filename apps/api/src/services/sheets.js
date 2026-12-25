import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

/**
 * Layanan dokumentasi Google Sheets (Google Sheets API v4 via googleapis).
 *
 * Tiga jenis tab:
 * 1. ScrapeDocumentation (Modul 1) - 15 kolom dokumentasi scrape:
 *    job_id, timestamp, sesi_folder, platform, source_url, custom_title, caption_src,
 *    likes, comments, views, relative_path, local_path, final_video_path, status, notes
 * 2. ContentQueue (suite) - 30 kolom antrean lintas modul sesuai scripts/backup-sheets-schema.json.
 * 3. PerformanceReview (Bagian 5) - evaluasi H+1/H+3/H+7: views, likes, comments, clicks,
 *    status_performa (WINNER/AVERAGE/FLOP), fallback lokal data/state/performance_fallback.json.
 *
 * Jika GOOGLE_SHEETS_ID / GOOGLE_APPLICATION_CREDENTIALS belum tersedia atau Google API gagal,
 * documentScrape() TIDAK melempar error: data dicatat ke data/state/sheets_fallback.json
 * dan peringatan informatif ditulis ke console + event SSE.
 */

const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const DOC_SHEET_FALLBACK_NAME = 'ScrapeDocumentation';
const PERFORMANCE_SHEET_FALLBACK_NAME = 'PerformanceReview';

export const SCRAPE_DOC_COLUMNS = Object.freeze([
  'job_id',
  'timestamp',
  'sesi_folder',
  'platform',
  'source_url',
  'custom_title',
  'caption_src',
  'likes',
  'comments',
  'views',
  'relative_path',
  'local_path',
  'final_video_path',
  'status',
  'notes'
]);

// Bagian 5: tab evaluasi performa H+1 / H+3 / H+7 (views, likes, comments, clicks, status_performa).
export const PERFORMANCE_COLUMNS = Object.freeze([
  'job_id',
  'title',
  'platform',
  'publish_url',
  'published_at',
  'target_platforms',
  'h1_checked_at',
  'h1_views',
  'h1_likes',
  'h1_comments',
  'h1_clicks',
  'h1_status_performa',
  'h3_checked_at',
  'h3_views',
  'h3_likes',
  'h3_comments',
  'h3_clicks',
  'h3_status_performa',
  'h7_checked_at',
  'h7_views',
  'h7_likes',
  'h7_comments',
  'h7_clicks',
  'h7_status_performa',
  'latest_milestone',
  'latest_status_performa',
  'latest_views',
  'latest_likes',
  'latest_comments',
  'latest_clicks',
  'winning_hook_id',
  'winning_marked_at',
  'evaluation_updated_at',
  'notes'
]);

let schemaCache = null;
let clientCache = null;
const readyTabs = new Set();

// ---------------------------------------------------------------------------
// Skema
// ---------------------------------------------------------------------------
function loadSchemaFile() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(env.sheetsSchemaPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new AppError(`Skema Google Sheets tidak dapat dibaca: ${error.message}`, {
      code: 'SHEETS_SCHEMA_INVALID',
      status: 500
    });
  }
  return parsed;
}

function extractSheet(parsed, name) {
  const sheetName = name || parsed?.spreadsheet?.defaultSheetName || parsed?.sheets?.[0]?.name || 'ContentQueue';
  const sheet = (parsed?.sheets || []).find((item) => item.name === sheetName) || null;
  const columns = (sheet?.columns || []).map((column) => column.name).filter(Boolean);
  return { sheetName: sheet?.name || sheetName, columns };
}

function getSchema() {
  if (schemaCache) return schemaCache;
  const parsed = loadSchemaFile();
  const schema = extractSheet(parsed, parsed?.spreadsheet?.defaultSheetName);
  if (!schema.columns.length) {
    throw new AppError('Skema Google Sheets tidak memiliki kolom.', { code: 'SHEETS_SCHEMA_INVALID', status: 500 });
  }
  schemaCache = schema;
  return schemaCache;
}

function getDocSchema() {
  let parsed = null;
  try {
    parsed = loadSchemaFile();
  } catch {
    parsed = null;
  }
  const configuredName = parsed?.spreadsheet?.scrapeDocumentationSheet || DOC_SHEET_FALLBACK_NAME;
  const schema = parsed ? extractSheet(parsed, configuredName) : { sheetName: DOC_SHEET_FALLBACK_NAME, columns: [] };
  const hasRequired = SCRAPE_DOC_COLUMNS.every((column) => schema.columns.includes(column));
  if (hasRequired) return { sheetName: schema.sheetName || DOC_SHEET_FALLBACK_NAME, columns: schema.columns };
  return { sheetName: DOC_SHEET_FALLBACK_NAME, columns: [...SCRAPE_DOC_COLUMNS] };
}

function getPerformanceSchema() {
  let parsed = null;
  try {
    parsed = loadSchemaFile();
  } catch {
    parsed = null;
  }
  const configuredName = parsed?.spreadsheet?.performanceReviewSheet || PERFORMANCE_SHEET_FALLBACK_NAME;
  const schema = parsed ? extractSheet(parsed, configuredName) : { sheetName: PERFORMANCE_SHEET_FALLBACK_NAME, columns: [] };
  const hasRequired = PERFORMANCE_COLUMNS.every((column) => schema.columns.includes(column));
  if (hasRequired) return { sheetName: schema.sheetName || PERFORMANCE_SHEET_FALLBACK_NAME, columns: schema.columns };
  return { sheetName: PERFORMANCE_SHEET_FALLBACK_NAME, columns: [...PERFORMANCE_COLUMNS] };
}

export function columnLetter(index) {
  let number = Number(index);
  if (!Number.isInteger(number) || number < 1) throw new Error('Index kolom harus >= 1.');
  let letters = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    number = Math.floor((number - 1) / 26);
  }
  return letters;
}

function quoteSheetName(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

function cellValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function jobToRow(job, columns) {
  return columns.map((column) => cellValue(job?.[column]));
}

export function rowToJob(row, columns) {
  const numericFields = new Set([
    'duration_seconds', 'publish_attempts', 'likes', 'comments', 'views',
    'h1_views', 'h1_likes', 'h1_comments', 'h1_clicks',
    'h3_views', 'h3_likes', 'h3_comments', 'h3_clicks',
    'h7_views', 'h7_likes', 'h7_comments', 'h7_clicks',
    'latest_views', 'latest_likes', 'latest_comments', 'latest_clicks'
  ]);
  const job = {};
  columns.forEach((column, index) => {
    const raw = row?.[index] ?? '';
    if (numericFields.has(column) && raw !== '') {
      const number = Number(raw);
      job[column] = Number.isFinite(number) ? number : raw;
    } else {
      job[column] = raw === null || raw === undefined ? '' : String(raw);
    }
  });
  return job;
}

// ---------------------------------------------------------------------------
// Konfigurasi & klien googleapis
// ---------------------------------------------------------------------------
export function isConfigured() {
  if (!env.googleSheetsId) {
    return {
      configured: false,
      reason: 'GOOGLE_SHEETS_ID belum diisi; dokumentasi disimpan ke fallback lokal data/state/sheets_fallback.json.'
    };
  }
  if (!env.googleApplicationCredentials || !fs.existsSync(env.googleApplicationCredentials)) {
    return {
      configured: false,
      reason: 'File kredensial Google (GOOGLE_APPLICATION_CREDENTIALS) tidak ditemukan; dokumentasi disimpan ke fallback lokal data/state/sheets_fallback.json.'
    };
  }
  return { configured: true };
}

function getClient() {
  if (clientCache) return clientCache;
  try {
    const raw = fs.readFileSync(env.googleApplicationCredentials, 'utf8').replace(/^\uFEFF/, '');
    const creds = JSON.parse(raw);
    if (!creds?.client_email || !creds?.private_key) {
      throw new Error('Kredensial service account harus berisi client_email dan private_key.');
    }
    const auth = new google.auth.JWT({
      email: creds.client_email,
      key: creds.private_key,
      scopes: [SHEETS_SCOPE]
    });
    clientCache = google.sheets({ version: 'v4', auth });
    return clientCache;
  } catch (error) {
    throw new AppError(`Klien Google Sheets gagal dibuat: ${error.message}`, {
      code: 'SHEETS_AUTH_ERROR',
      status: 500
    });
  }
}

function googleErrorMessage(error) {
  return error?.response?.data?.error?.message
    || error?.response?.data?.error_description
    || error?.message
    || 'unknown error';
}

// ---------------------------------------------------------------------------
// Operasi tab & baris
// ---------------------------------------------------------------------------
async function getSheetTitles(client) {
  const response = await client.spreadsheets.get({
    spreadsheetId: env.googleSheetsId,
    fields: 'sheets.properties.title'
  });
  return (response.data.sheets || []).map((sheet) => sheet?.properties?.title).filter(Boolean);
}

async function ensureTab(client, { sheetName, columns }) {
  const cacheKey = `${env.googleSheetsId}::${sheetName}::${columns.join('|')}`;
  if (readyTabs.has(cacheKey)) return;

  const titles = await getSheetTitles(client);
  if (!titles.includes(sheetName)) {
    await client.spreadsheets.batchUpdate({
      spreadsheetId: env.googleSheetsId,
      requestBody: {
        requests: [{ addSheet: { properties: { title: sheetName } } }]
      }
    });
  }

  const headerRange = `${quoteSheetName(sheetName)}!A1:${columnLetter(columns.length)}1`;
  const current = await client.spreadsheets.values.get({
    spreadsheetId: env.googleSheetsId,
    range: headerRange
  });
  const headerRow = current.data.values?.[0] || [];
  const matches = headerRow.length === columns.length
    && columns.every((column, index) => String(headerRow[index] ?? '') === column);

  if (!matches) {
    await client.spreadsheets.values.update({
      spreadsheetId: env.googleSheetsId,
      range: headerRange,
      valueInputOption: 'RAW',
      requestBody: { values: [columns] }
    });
  }
  readyTabs.add(cacheKey);
}

async function upsertRow(client, { sheetName, columns, keyValue, row }) {
  const lastColumn = columnLetter(columns.length);
  const keyRange = `${quoteSheetName(sheetName)}!A2:A100000`;
  const existing = await client.spreadsheets.values.get({
    spreadsheetId: env.googleSheetsId,
    range: keyRange
  });
  const rows = existing.data.values || [];
  const index = rows.findIndex((cells) => String(cells?.[0] ?? '') === String(keyValue));

  if (index >= 0) {
    const rowNumber = index + 2;
    const updateRange = `${quoteSheetName(sheetName)}!A${rowNumber}:${lastColumn}${rowNumber}`;
    await client.spreadsheets.values.update({
      spreadsheetId: env.googleSheetsId,
      range: updateRange,
      valueInputOption: 'RAW',
      requestBody: { values: [row] }
    });
    return { mode: 'updated', rowNumber };
  }

  const appended = await client.spreadsheets.values.append({
    spreadsheetId: env.googleSheetsId,
    range: `${quoteSheetName(sheetName)}!A1`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] }
  });
  return { mode: 'appended', updatedRange: appended.data?.updates?.updatedRange || null };
}

function toCount(value) {
  if (value === null || value === undefined || value === '') return 0;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

/**
 * Membentuk record dokumentasi Modul 1 (15 kolom) dari job internal.
 */
export function buildScrapeDoc(job = {}) {
  const notes = job.notes;
  return {
    job_id: String(job.id ?? job.job_id ?? ''),
    timestamp: job.downloaded_at || job.timestamp || new Date().toISOString(),
    sesi_folder: String(job.session_folder || job.sesi_folder || ''),
    platform: String(job.source_platform || job.platform || ''),
    source_url: String(job.source_url || ''),
    custom_title: String(job.custom_title || job.title || ''),
    caption_src: String(job.caption_src ?? ''),
    likes: toCount(job.likes),
    comments: toCount(job.comments),
    views: toCount(job.views),
    relative_path: String(job.relative_path || ''),
    local_path: String(job.local_path || ''),
    final_video_path: String(job.final_video_path || ''),
    status: String(job.status || 'DOWNLOADED'),
    notes: notes === undefined || notes === null ? '' : (typeof notes === 'string' ? notes : JSON.stringify(notes))
  };
}

/**
 * Membentuk record tab PerformanceReview (Bagian 5) dari job + evaluation H+1/H+3/H+7.
 */
export function buildPerformanceRow(job = {}) {
  const evaluation = job?.evaluation && typeof job.evaluation === 'object' ? job.evaluation : {};
  const pick = (flatKey, nested) => {
    const flat = job?.[flatKey];
    if (flat !== undefined && flat !== null && flat !== '') return flat;
    return nested;
  };

  const row = {
    job_id: String(job.id ?? job.job_id ?? ''),
    title: String(job.custom_title || job.title || ''),
    platform: String(job.source_platform || job.platform || ''),
    publish_url: String(job.publish_url || ''),
    published_at: String(job.published_at || job.posted_at || ''),
    target_platforms: Array.isArray(job.target_platforms)
      ? job.target_platforms.join(', ')
      : String(job.target_platforms || '')
  };

  const completed = [];
  for (const key of ['h1', 'h3', 'h7']) {
    const entry = evaluation[key] && typeof evaluation[key] === 'object' ? evaluation[key] : {};
    const checkedAt = String(pick(`${key}_checked_at`, entry.checked_at) || '');
    const hasEval = Boolean(checkedAt);
    row[`${key}_checked_at`] = checkedAt;
    for (const field of ['views', 'likes', 'comments', 'clicks']) {
      row[`${key}_${field}`] = hasEval ? toCount(pick(`${key}_${field}`, entry[field])) : '';
    }
    row[`${key}_status_performa`] = hasEval
      ? String(pick(`${key}_status_performa`, entry.status_performa) || '')
      : '';
    if (hasEval) completed.push({ key, checkedAt, entry });
  }

  completed.sort((a, b) => (Date.parse(a.checkedAt) || 0) - (Date.parse(b.checkedAt) || 0));
  const latest = completed[completed.length - 1] || null;
  row.latest_milestone = latest ? latest.key : '';
  row.latest_status_performa = latest
    ? String(latest.entry.status_performa || row[`${latest.key}_status_performa`] || '')
    : '';
  for (const field of ['views', 'likes', 'comments', 'clicks']) {
    row[`latest_${field}`] = latest ? row[`${latest.key}_${field}`] : '';
  }
  row.winning_hook_id = String(job.winning_hook_id || '');
  row.winning_marked_at = String(job.winning_marked_at || '');
  row.evaluation_updated_at = String(job.evaluation_updated_at || '');
  row.notes = latest?.entry?.note ? String(latest.entry.note) : String(job.evaluation_note || '');
  return row;
}

// ---------------------------------------------------------------------------
// Fallback lokal: data/state/sheets_fallback.json
// ---------------------------------------------------------------------------
export function fallbackFilePath() {
  return path.join(env.stateDir, 'sheets_fallback.json');
}

function writeFallbackDoc(doc, { reason = '' } = {}) {
  const file = fallbackFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });

  let store = {
    version: 1,
    mode: 'local-fallback',
    columns: [...SCRAPE_DOC_COLUMNS],
    rows: [],
    updatedAt: null,
    reason: ''
  };

  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (Array.isArray(parsed?.rows)) {
        store = {
          ...store,
          ...parsed,
          columns: Array.isArray(parsed.columns) && parsed.columns.length ? parsed.columns : store.columns,
          rows: parsed.rows
        };
      }
    } catch (error) {
      const backup = `${file}.corrupt-${Date.now()}.bak`;
      try {
        fs.copyFileSync(file, backup);
      } catch {
        // abaikan
      }
      logger.warn('sheets', `File fallback ${file} rusak (${error.message}); backup ke ${backup} dan mulai dari daftar kosong.`, {
        eventType: 'sheets.fallback'
      });
    }
  }

  const index = store.rows.findIndex((row) => String(row?.job_id ?? '') === String(doc.job_id));
  const record = { ...doc };
  if (index >= 0) store.rows[index] = record;
  else store.rows.push(record);

  store.version = 1;
  store.mode = 'local-fallback';
  store.columns = [...SCRAPE_DOC_COLUMNS];
  store.reason = reason || store.reason || '';
  store.updatedAt = new Date().toISOString();

  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpFile, file);
  return { path: file, row: record };
}

export function readFallbackDocs() {
  const file = fallbackFilePath();
  if (!fs.existsSync(file)) {
    return { configured: false, path: file, columns: [...SCRAPE_DOC_COLUMNS], rows: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return {
      configured: true,
      path: file,
      columns: Array.isArray(parsed?.columns) ? parsed.columns : [...SCRAPE_DOC_COLUMNS],
      rows: Array.isArray(parsed?.rows) ? parsed.rows : [],
      updatedAt: parsed?.updatedAt || null
    };
  } catch (error) {
    return { configured: false, path: file, columns: [...SCRAPE_DOC_COLUMNS], rows: [], error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Fallback lokal tab PerformanceReview: data/state/performance_fallback.json
// ---------------------------------------------------------------------------
export function performanceFallbackFilePath() {
  return path.join(env.stateDir, 'performance_fallback.json');
}

function writePerformanceFallback(doc, { reason = '' } = {}) {
  const file = performanceFallbackFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });

  let store = {
    version: 1,
    mode: 'local-fallback',
    sheetName: PERFORMANCE_SHEET_FALLBACK_NAME,
    columns: [...PERFORMANCE_COLUMNS],
    rows: [],
    updatedAt: null,
    reason: ''
  };

  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (Array.isArray(parsed?.rows)) {
        store = {
          ...store,
          ...parsed,
          columns: [...PERFORMANCE_COLUMNS],
          rows: parsed.rows
        };
      }
    } catch (error) {
      const backup = `${file}.corrupt-${Date.now()}.bak`;
      try {
        fs.copyFileSync(file, backup);
      } catch {
        // abaikan
      }
      logger.warn('sheets', `File fallback ${file} rusak (${error.message}); backup ke ${backup} dan mulai dari daftar kosong.`, {
        eventType: 'sheets.fallback'
      });
    }
  }

  const index = store.rows.findIndex((row) => String(row?.job_id ?? '') === String(doc.job_id));
  const record = { ...doc };
  if (index >= 0) store.rows[index] = record;
  else store.rows.push(record);

  store.version = 1;
  store.mode = 'local-fallback';
  store.sheetName = PERFORMANCE_SHEET_FALLBACK_NAME;
  store.columns = [...PERFORMANCE_COLUMNS];
  store.reason = reason || store.reason || '';
  store.updatedAt = new Date().toISOString();

  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpFile, file);
  return { path: file, row: record };
}

export function readPerformanceFallback() {
  const file = performanceFallbackFilePath();
  if (!fs.existsSync(file)) {
    return { configured: false, path: file, sheetName: PERFORMANCE_SHEET_FALLBACK_NAME, columns: [...PERFORMANCE_COLUMNS], rows: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return {
      configured: true,
      path: file,
      sheetName: parsed?.sheetName || PERFORMANCE_SHEET_FALLBACK_NAME,
      columns: Array.isArray(parsed?.columns) && parsed.columns.length ? parsed.columns : [...PERFORMANCE_COLUMNS],
      rows: Array.isArray(parsed?.rows) ? parsed.rows : [],
      updatedAt: parsed?.updatedAt || null
    };
  } catch (error) {
    return {
      configured: false,
      path: file,
      sheetName: PERFORMANCE_SHEET_FALLBACK_NAME,
      columns: [...PERFORMANCE_COLUMNS],
      rows: [],
      error: error.message
    };
  }
}

// ---------------------------------------------------------------------------
// API publik: dokumentasi Modul 1 (aman tanpa kredensial)
// ---------------------------------------------------------------------------
/**
 * Menulis satu baris dokumentasi scrape ke tab ScrapeDocumentation, atau ke
 * data/state/sheets_fallback.json bila Google Sheets belum tersedia.
 * Tidak pernah melempar error karena masalah kredensial/jaringan.
 */
export async function documentScrape(job) {
  const doc = buildScrapeDoc(job);
  const jobId = doc.job_id;
  const config = isConfigured();

  if (config.configured) {
    try {
      const { sheetName, columns } = getDocSchema();
      const client = getClient();
      await ensureTab(client, { sheetName, columns });
      const row = columns.map((column) => cellValue(doc[column]));
      const result = await upsertRow(client, { sheetName, columns, keyValue: jobId, row });
      logger.info('sheets', `Dokumentasi ${jobId} tersinkron ke Google Sheets tab "${sheetName}" (${result.mode}).`, {
        eventType: 'sheets.synced',
        jobId,
        sheetName,
        mode: result.mode,
        status: doc.status
      });
      return {
        synced: true,
        mode: 'google-sheets',
        sheetName,
        result: result.mode,
        ...(result.rowNumber ? { rowNumber: result.rowNumber } : {}),
        ...(result.updatedRange ? { updatedRange: result.updatedRange } : {}),
        doc
      };
    } catch (error) {
      const remoteError = googleErrorMessage(error);
      logger.warn('sheets', `Google Sheets gagal (${remoteError}). Dokumentasi ${jobId} dialihkan ke fallback lokal.`, {
        eventType: 'sheets.error',
        scope: 'scrape',
        jobId,
        message: remoteError
      });
      const fallback = writeFallbackDoc(doc, { reason: `Google Sheets gagal: ${remoteError}` });
      const reason = `Google Sheets gagal (${remoteError}); dokumentasi disimpan di fallback lokal ${fallback.path}.`;
      logger.warn('sheets', `Google Sheets tidak tersedia — dokumentasi ${jobId} dicatat di ${fallback.path}.`, {
        eventType: 'sheets.fallback',
        jobId,
        fallbackPath: fallback.path,
        reason
      });
      return { synced: false, mode: 'local-fallback', fallbackPath: fallback.path, reason, doc, row: fallback.row };
    }
  }

  const fallback = writeFallbackDoc(doc, { reason: config.reason });
  logger.warn('sheets', `Google Sheets belum tersedia (${config.reason}) — dokumentasi ${jobId} dicatat di fallback lokal ${fallback.path}.`, {
    eventType: 'sheets.fallback',
    jobId,
    fallbackPath: fallback.path,
    reason: config.reason
  });
  return {
    synced: false,
    mode: 'local-fallback',
    fallbackPath: fallback.path,
    reason: config.reason,
    doc,
    row: fallback.row
  };
}

// ---------------------------------------------------------------------------
// API publik: antrean suite ContentQueue (30 kolom, Modul 2 & 3)
// ---------------------------------------------------------------------------
export async function syncJob(job) {
  const config = isConfigured();
  if (!config.configured) {
    return { synced: false, reason: config.reason };
  }

  try {
    const { sheetName, columns } = getSchema();
    const client = getClient();
    await ensureTab(client, { sheetName, columns });
    const row = jobToRow(job, columns);
    const result = await upsertRow(client, { sheetName, columns, keyValue: job.id, row });
    return {
      synced: true,
      mode: result.mode,
      sheetName,
      ...(result.rowNumber ? { rowNumber: result.rowNumber } : {}),
      ...(result.updatedRange ? { updatedRange: result.updatedRange } : {})
    };
  } catch (error) {
    throw new AppError(`Sinkronisasi Google Sheets gagal: ${googleErrorMessage(error)}`, {
      code: 'SHEETS_API_ERROR',
      status: 502
    });
  }
}

export async function fetchJobs() {
  const config = isConfigured();
  if (!config.configured) {
    return { configured: false, jobs: [], reason: config.reason };
  }

  try {
    const { sheetName, columns } = getSchema();
    const client = getClient();
    await ensureTab(client, { sheetName, columns });
    const range = `${quoteSheetName(sheetName)}!A2:${columnLetter(columns.length)}`;
    const response = await client.spreadsheets.values.get({
      spreadsheetId: env.googleSheetsId,
      range
    });
    const rows = Array.isArray(response.data.values) ? response.data.values : [];
    const jobs = rows
      .filter((row) => row && String(row[0] ?? '').trim() !== '')
      .map((row) => rowToJob(row, columns));
    return { configured: true, sheetName, jobs };
  } catch (error) {
    throw new AppError(`Gagal membaca Google Sheets: ${googleErrorMessage(error)}`, {
      code: 'SHEETS_API_ERROR',
      status: 502
    });
  }
}

/** Membaca dokumentasi Modul 1 dari Google Sheets (atau fallback bila belum terkonfigurasi). */
export async function fetchScrapeDocs() {
  const config = isConfigured();
  if (!config.configured) {
    const fallback = readFallbackDocs();
    return { configured: false, source: 'local-fallback', sheetName: DOC_SHEET_FALLBACK_NAME, columns: fallback.columns, rows: fallback.rows, reason: config.reason };
  }
  try {
    const { sheetName, columns } = getDocSchema();
    const client = getClient();
    await ensureTab(client, { sheetName, columns });
    const range = `${quoteSheetName(sheetName)}!A2:${columnLetter(columns.length)}`;
    const response = await client.spreadsheets.values.get({ spreadsheetId: env.googleSheetsId, range });
    const rows = (response.data.values || [])
      .filter((row) => row && String(row[0] ?? '').trim() !== '')
      .map((row) => rowToJob(row, columns));
    return { configured: true, source: 'google-sheets', sheetName, columns, rows };
  } catch (error) {
    const remoteError = googleErrorMessage(error);
    const fallback = readFallbackDocs();
    logger.warn('sheets', `Gagal membaca tab dokumentasi (${remoteError}); memakai fallback lokal.`, { eventType: 'sheets.error', scope: 'docs', message: remoteError });
    return { configured: false, source: 'local-fallback', sheetName: DOC_SHEET_FALLBACK_NAME, columns: fallback.columns, rows: fallback.rows, reason: remoteError };
  }
}

/**
 * Bagian 5: sinkronisasi evaluasi performa H+1/H+3/H+7 ke tab PerformanceReview.
 * Bila Google Sheets belum dikonfigurasi / gagal, data ditulis ke
 * data/state/performance_fallback.json (tidak pernah melempar error).
 */
export async function syncEvaluation(job) {
  const doc = buildPerformanceRow(job);
  const config = isConfigured();

  if (config.configured) {
    try {
      const { sheetName, columns } = getPerformanceSchema();
      const client = getClient();
      await ensureTab(client, { sheetName, columns });
      const row = columns.map((column) => cellValue(doc[column]));
      const result = await upsertRow(client, { sheetName, columns, keyValue: doc.job_id, row });
      logger.info('sheets', `Evaluasi performa ${doc.job_id} tersinkron ke Google Sheets tab "${sheetName}" (${result.mode}).`, {
        eventType: 'sheets.synced',
        scope: 'performance',
        jobId: doc.job_id,
        sheetName,
        mode: result.mode
      });
      return {
        synced: true,
        mode: 'google-sheets',
        sheetName,
        result: result.mode,
        ...(result.rowNumber ? { rowNumber: result.rowNumber } : {}),
        ...(result.updatedRange ? { updatedRange: result.updatedRange } : {}),
        doc
      };
    } catch (error) {
      const remoteError = googleErrorMessage(error);
      logger.warn('sheets', `Google Sheets gagal (${remoteError}). Evaluasi ${doc.job_id} dialihkan ke fallback lokal.`, {
        eventType: 'sheets.error',
        scope: 'performance',
        jobId: doc.job_id,
        message: remoteError
      });
      const fallback = writePerformanceFallback(doc, { reason: `Google Sheets gagal: ${remoteError}` });
      return {
        synced: false,
        mode: 'local-fallback',
        fallbackPath: fallback.path,
        reason: `Google Sheets gagal (${remoteError}); evaluasi disimpan di fallback lokal ${fallback.path}.`,
        doc,
        row: fallback.row
      };
    }
  }

  const fallback = writePerformanceFallback(doc, { reason: config.reason });
  logger.info('sheets', `Evaluasi ${doc.job_id} dicatat di fallback lokal ${fallback.path} (Google Sheets belum tersedia).`, {
    eventType: 'sheets.fallback',
    scope: 'performance',
    jobId: doc.job_id,
    fallbackPath: fallback.path
  });
  return {
    synced: false,
    mode: 'local-fallback',
    fallbackPath: fallback.path,
    reason: config.reason,
    doc,
    row: fallback.row
  };
}

export async function fetchEvaluations() {
  const config = isConfigured();
  if (!config.configured) {
    const fallback = readPerformanceFallback();
    return {
      configured: false,
      source: 'local-fallback',
      sheetName: fallback.sheetName,
      columns: fallback.columns,
      rows: fallback.rows,
      reason: config.reason
    };
  }
  try {
    const { sheetName, columns } = getPerformanceSchema();
    const client = getClient();
    await ensureTab(client, { sheetName, columns });
    const range = `${quoteSheetName(sheetName)}!A2:${columnLetter(columns.length)}`;
    const response = await client.spreadsheets.values.get({ spreadsheetId: env.googleSheetsId, range });
    const rows = (response.data.values || [])
      .filter((row) => row && String(row[0] ?? '').trim() !== '')
      .map((row) => rowToJob(row, columns));
    return { configured: true, source: 'google-sheets', sheetName, columns, rows };
  } catch (error) {
    const remoteError = googleErrorMessage(error);
    const fallback = readPerformanceFallback();
    logger.warn('sheets', `Gagal membaca tab PerformanceReview (${remoteError}); memakai fallback lokal.`, {
      eventType: 'sheets.error', scope: 'performance', message: remoteError
    });
    return {
      configured: false,
      source: 'local-fallback',
      sheetName: fallback.sheetName,
      columns: fallback.columns,
      rows: fallback.rows,
      reason: remoteError
    };
  }
}

export const sheets = {
  isConfigured,
  documentScrape,
  buildScrapeDoc,
  syncJob,
  fetchJobs,
  fetchScrapeDocs,
  readFallbackDocs,
  fallbackFilePath,
  syncEvaluation,
  fetchEvaluations,
  buildPerformanceRow,
  readPerformanceFallback,
  performanceFallbackFilePath,
  jobToRow,
  rowToJob,
  columnLetter,
  SCRAPE_DOC_COLUMNS,
  PERFORMANCE_COLUMNS
};

export default sheets;
