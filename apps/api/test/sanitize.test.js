import test from 'node:test';
import assert from 'node:assert/strict';
import { appendUniqueSuffix, sanitizeFolderName } from '../src/utils/sanitize.js';

test('sanitizeFolderName membersihkan karakter ilegal Windows dan emoji', () => {
  const result = sanitizeFolderName('Promo 🔥 Diskon 50%: "Spesial" <2026> | Episode?*');
  assert.equal(result, 'Promo-Diskon-50-Spesial-2026-Episode');
  assert.ok(!/[<>:"/\\|?*]/.test(result));
});

test('sanitizeFolderName mempertahankan huruf Unicode dan titik yang aman', () => {
  assert.equal(sanitizeFolderName('Tips Sehat: Ep. 1 — Rahasia!'), 'Tips-Sehat-Ep.-1-Rahasia');
  assert.equal(sanitizeFolderName('Café Ünik #1'), 'Café-Ünik-1');
});

test('sanitizeFolderName menangani nama reserved Windows', () => {
  assert.equal(sanitizeFolderName('CON'), 'video-CON');
  assert.equal(sanitizeFolderName('nul'), 'video-nul');
  assert.equal(sanitizeFolderName('COM1'), 'video-COM1');
  assert.equal(sanitizeFolderName('LPT9.txt'), 'video-LPT9.txt');
  assert.equal(sanitizeFolderName('console'), 'console');
});

test('sanitizeFolderName memotong panjang dan memakai fallback', () => {
  const long = sanitizeFolderName('a'.repeat(50) + ' 🔥🔥🔥 ' + 'b'.repeat(100), { maxLength: 40 });
  assert.ok(long.length <= 40);
  assert.ok(!long.endsWith('-'));

  assert.equal(sanitizeFolderName('🔥🔥🔥', { fallback: 'video-id123' }), 'video-id123');
  assert.equal(sanitizeFolderName('...', { fallback: '' }), 'video');
  assert.equal(sanitizeFolderName(null, { fallback: 'fallback' }), 'fallback');
});

test('appendUniqueSuffix menghasilkan nama unik yang tetap aman dan terbatas', () => {
  const name = appendUniqueSuffix('Judul Video Panjang Sekali 🔥', 'dQw4w9WgXcQ', 30);
  assert.ok(name.length <= 30);
  assert.ok(name.endsWith('-dQw4w9WgXcQ'));
  assert.ok(!/[<>:"/\\|?*]/.test(name));
});
