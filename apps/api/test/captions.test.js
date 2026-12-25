import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAss,
  buildFallbackCues,
  buildSrt,
  formatAssTime,
  formatSrtTime,
  normalizeCues,
  splitTextForCaptions
} from '../src/utils/captions.js';

test('format waktu ASS dan SRT', () => {
  assert.equal(formatAssTime(0), '0:00:00.00');
  assert.equal(formatAssTime(65.456), '0:01:05.46');
  assert.equal(formatAssTime(3661.2), '1:01:01.20');
  assert.equal(formatSrtTime(0), '00:00:00,000');
  assert.equal(formatSrtTime(65.456), '00:01:05,456');
  assert.equal(formatSrtTime(3661.2), '01:01:01,200');
});

test('splitTextForCaptions memecah kalimat panjang', () => {
  const text = 'Ini kalimat pertama yang cukup pendek. Ini kalimat kedua yang sengaja dibuat sangat panjang supaya harus dipecah menjadi beberapa potongan caption yang lebih mudah dibaca oleh penonton video pendek.';
  const chunks = splitTextForCaptions(text);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 46, `chunk terlalu panjang: ${chunk}`);
    assert.ok(chunk.split(' ').length <= 8, `terlalu banyak kata: ${chunk}`);
  }
});

test('buildFallbackCues menutupi seluruh durasi', () => {
  const text = 'Hook menarik. Isi bermanfaat. CTA jelas.';
  const cues = buildFallbackCues(text, 12);
  assert.ok(cues.length >= 1);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[cues.length - 1].end, 12);
  for (let i = 1; i < cues.length; i += 1) {
    assert.ok(cues[i].start >= cues[i - 1].end);
  }
});

test('normalizeCues menskalakan timing Gemini ke durasi voiceover asli', () => {
  const raw = [
    { start: 0, end: 15, text: 'Hook pertama yang menarik' },
    { start: 15, end: 30, text: 'Isi yang bermanfaat untuk semua' },
    { start: 30, end: 30.2, text: 'terlalu pendek' }
  ];
  const cues = normalizeCues(raw, 9, 'fallback');
  assert.ok(cues.length >= 2);
  assert.equal(cues[0].start, 0);
  assert.ok(cues[cues.length - 1].end <= 9);
  assert.ok(cues[1].start >= cues[0].end);
  assert.equal(cues[1].text, 'Isi yang bermanfaat untuk semua');
  for (const cue of cues) {
    assert.ok(cue.end > cue.start);
    assert.ok(cue.end <= 9);
  }
});

test('normalizeCues memakai fallback bila data Gemini kosong', () => {
  const cues = normalizeCues([], 6, 'Satu dua tiga. Empat lima enam.');
  assert.ok(cues.length >= 1);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[cues.length - 1].end, 6);
});

test('buildAss dan buildSrt menghasilkan format yang benar', () => {
  const cues = [
    { start: 0, end: 1.5, text: 'Halo {dunia}' },
    { start: 1.5, end: 3, text: 'Baris kedua, aman.' }
  ];
  const ass = buildAss(cues);
  assert.match(ass, /\[Script Info\]/);
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /PlayResY: 1920/);
  assert.match(ass, /Dialogue: 0,0:00:00\.00,0:00:01\.50,Default,,0,0,0,,Halo dunia/);
  assert.ok(!ass.includes('{dunia}'));

  const srt = buildSrt(cues);
  assert.match(srt, /1\n00:00:00,000 --> 00:00:01,500\nHalo/);
  assert.match(srt, /2\n00:00:01,500 --> 00:00:03,000\nBaris kedua, aman\./);
});
