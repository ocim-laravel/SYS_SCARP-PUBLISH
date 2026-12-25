import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../src/config/env.js';
import { resolveFfmpeg, resolveFfprobe } from '../src/utils/binaries.js';
import { runCommand } from '../src/utils/process.js';
import { writeCaptions } from '../src/utils/captions.js';
import {
  buildFfmpegArgs,
  escapeFilterPath,
  loadPreset,
  probeMedia,
  renderVideo
} from '../src/services/ffmpeg.js';

test('escapeFilterPath meng-escape path Windows dan memakai path relatif jika di dalam cwd', () => {
  assert.equal(escapeFilterPath('assets/captions.ass', 'D:\\Job Satu'), 'assets/captions.ass');
  assert.equal(
    escapeFilterPath('C:\\Users\\ASUS\\My Videos\\captions.ass', 'D:\\Job Satu'),
    'C\\:/Users/ASUS/My\\ Videos/captions.ass'
  );
  assert.equal(
    escapeFilterPath('D:\\Job Satu\\assets\\captions.ass', 'D:\\Job Satu'),
    'assets/captions.ass'
  );
});

test('buildFfmpegArgs memuat semua guardrail render', () => {
  const preset = loadPreset();
  const cwd = path.join(env.projectRoot, 'media', 'asset', 'sesi(25.12.2026)', 'contoh');
  const args = buildFfmpegArgs({
    preset,
    cwd,
    rawInput: path.join(cwd, 'raw', 'source.mp4'),
    voiceInput: path.join(cwd, 'assets', 'voiceover.mp3'),
    captionsAssPath: path.join(cwd, 'assets', 'captions.ass'),
    outputPath: path.join(cwd, 'final', 'ready_to_upload.mp4'),
    encoder: 'h264_nvenc'
  });
  const joined = args.join(' ');
  assert.ok(joined.includes('-stream_loop -1 -i raw/source.mp4'));
  assert.ok(joined.includes('-i assets/voiceover.mp3'));
  assert.ok(joined.includes('subtitles=assets/captions.ass'));
  assert.ok(joined.includes('-c:v h264_nvenc'));
  assert.ok(joined.includes('-pix_fmt yuv420p'));
  assert.ok(joined.includes('-c:a aac'));
  assert.ok(joined.includes('-ar 48000'));
  assert.ok(joined.includes('-shortest'));
  assert.ok(joined.includes('-movflags +faststart'));
  assert.ok(joined.includes('-map_metadata -1'));
  assert.ok(joined.includes('-fflags +bitexact'));
  assert.equal(args[args.length - 1], 'final/ready_to_upload.mp4');
  assert.ok(!joined.includes(env.projectRoot), 'path absolut project tidak boleh masuk argumen saat cwd sudah di folder job');
});

test('renderVideo: loop video pendek, burn subtitle, yuv420p, AAC 48kHz, metadata bersih, faststart', { timeout: 240_000 }, async (t) => {
  const ffmpeg = resolveFfmpeg();
  const ffprobe = resolveFfprobe();
  if (!ffmpeg || !ffprobe) {
    t.skip('FFmpeg/ffprobe tidak tersedia');
    return;
  }

  const jobDir = path.join(env.tempDir, `test-render-${process.pid}-${Date.now()}`);
  const rawDir = path.join(jobDir, 'raw');
  const assetsDir = path.join(jobDir, 'assets');
  const finalDir = path.join(jobDir, 'final');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(finalDir, { recursive: true });

  try {
    // Video sumber hanya 1.2 detik; voiceover 3.4 detik -> harus di-loop.
    await runCommand(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30:duration=1.2',
      '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=1.2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      path.join(rawDir, 'source.mp4')
    ], { cwd: jobDir, timeoutMs: 60_000 });

    await runCommand(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.4',
      '-c:a', 'libmp3lame', '-b:a', '128k',
      path.join(assetsDir, 'voiceover.mp3')
    ], { cwd: jobDir, timeoutMs: 60_000 });

    const captions = [
      { start: 0, end: 1.4, text: 'Hook affiliate yang menarik' },
      { start: 1.4, end: 2.6, text: 'Isi bermanfaat dan jelas' },
      { start: 2.6, end: 3.35, text: 'Cek tautan di bio sekarang' }
    ];
    writeCaptions({
      cues: captions,
      assPath: path.join(jobDir, 'assets', 'captions.ass'),
      srtPath: path.join(jobDir, 'assets', 'captions.srt')
    });

    const attempts = [];
    const result = await renderVideo({
      jobDir,
      rawInput: 'raw/source.mp4',
      voiceInput: 'assets/voiceover.mp3',
      captionsAssPath: 'assets/captions.ass',
      outputPath: 'final/ready_to_upload.mp4',
      preset: loadPreset(),
      onAttempt: (attempt) => attempts.push(attempt)
    });

    assert.equal(result.outputPath, path.join(jobDir, 'final', 'ready_to_upload.mp4'));
    assert.ok(['h264_nvenc', 'libx264'].includes(result.encoder));
    assert.ok(fs.existsSync(result.outputPath));
    assert.ok(attempts.length >= 1);

    const media = await probeMedia(result.outputPath);
    const video = media.streams.find((stream) => stream.codec_type === 'video');
    const audio = media.streams.find((stream) => stream.codec_type === 'audio');
    const duration = Number(media.format.duration);

    assert.ok(video, 'harus punya stream video');
    assert.ok(audio, 'harus punya stream audio');
    assert.equal(video.codec_name, 'h264');
    assert.equal(video.pix_fmt, 'yuv420p');
    assert.equal(Number(video.width), 1080);
    assert.equal(Number(video.height), 1920);
    assert.equal(video.avg_frame_rate, '30/1');
    assert.equal(audio.codec_name, 'aac');
    assert.equal(Number(audio.sample_rate), 48000);
    assert.equal(Number(audio.channels), 2);

    // Video 1.2 detik harus ter-loop mengikuti voiceover 3.4 detik.
    assert.ok(duration > 3.1 && duration < 3.8, `durasi output tidak sesuai voiceover: ${duration}`);
    assert.equal(media.format.tags?.encoder, undefined, 'tag encoder tidak boleh tersisa');
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
});
