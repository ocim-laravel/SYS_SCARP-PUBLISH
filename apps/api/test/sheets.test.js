import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../src/config/env.js';
import { columnLetter, jobToRow, rowToJob } from '../src/services/sheets.js';

function schemaColumns() {
  const schema = JSON.parse(fs.readFileSync(path.join(env.projectRoot, 'scripts', 'backup-sheets-schema.json'), 'utf8'));
  const sheet = schema.sheets.find((item) => item.name === schema.spreadsheet.defaultSheetName);
  return sheet.columns.map((column) => column.name);
}

test('columnLetter memetakan indeks ke huruf kolom Sheets', () => {
  assert.equal(columnLetter(1), 'A');
  assert.equal(columnLetter(26), 'Z');
  assert.equal(columnLetter(27), 'AA');
  assert.equal(columnLetter(30), 'AD');
  assert.equal(columnLetter(52), 'AZ');
  assert.equal(columnLetter(53), 'BA');
  assert.throws(() => columnLetter(0));
});

test('jobToRow mengikuti urutan kolom skema dan rowToJob mengembalikan tipe numerik', () => {
  const columns = schemaColumns();
  assert.equal(columns.length, 30);
  assert.equal(columns[0], 'id');
  assert.ok(columns.includes('relative_path'));
  assert.ok(columns.includes('local_path'));
  assert.ok(columns.includes('status'));

  const job = {
    id: 'abc-123',
    source_url: 'https://example.com/v/1',
    title: 'Judul',
    duration_seconds: 42.5,
    relative_path: 'media/asset/sesi(25.12.2026)/judul/raw/source.mp4',
    local_path: 'D:\\Contoh\\source.mp4',
    status: 'DOWNLOADED',
    publish_attempts: 0
  };
  const row = jobToRow(job, columns);
  assert.equal(row.length, columns.length);
  assert.equal(row[0], 'abc-123');
  assert.equal(row[columns.indexOf('duration_seconds')], 42.5);
  assert.equal(row[columns.indexOf('relative_path')], job.relative_path);
  assert.equal(row[columns.indexOf('local_path')], job.local_path);
  assert.equal(row[columns.indexOf('status')], 'DOWNLOADED');

  const back = rowToJob(row.map(String), columns);
  assert.equal(back.id, 'abc-123');
  assert.equal(back.duration_seconds, 42.5);
  assert.equal(back.publish_attempts, 0);
  assert.equal(back.status, 'DOWNLOADED');
  assert.equal(back.local_path, job.local_path);
});
