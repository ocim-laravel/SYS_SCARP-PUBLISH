import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('producer alur baru: Metadata Gemini 4 platform -> Edit/Render tanpa voiceover -> EDITED (fetch dimock, FFmpeg asli)', { timeout: 240_000 }, async (t) => {
  const projectRoot = path.resolve(import.meta.dirname, '../../..');
  const stamp = `${process.pid}-${Date.now()}`;
  const sandbox = path.join(projectRoot, 'data', 'temp', `test-producer-${stamp}`);
  const mediaDir = path.join(sandbox, 'media');
  const stateDir = path.join(sandbox, 'state');

  // Set env SEBELUM mengimpor modul apa pun yang membaca env.js.
  process.env.MEDIA_BASE_DIR = mediaDir;
  process.env.STATE_DIR = stateDir;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.ELEVENLABS_API_KEY = '';
  process.env.ELEVENLABS_VOICE_ID = '';
  process.env.GOOGLE_SHEETS_ID = '';
  process.env.PREFERRED_ENCODER = 'h264_nvenc';

  const { resolveFfmpeg, resolveFfprobe } = await import('../src/utils/binaries.js');
  const { runCommand } = await import('../src/utils/process.js');
  const ffmpeg = resolveFfmpeg();
  const ffprobe = resolveFfprobe();
  if (!ffmpeg || !ffprobe) {
    t.skip('FFmpeg/ffprobe tidak tersedia');
    return;
  }

  const { stateStore, newJobId } = await import('../src/services/stateStore.js');
  const { produceJob } = await import('../src/services/producer.js');
  const { getJobPaths } = await import('../src/utils/paths.js');
  const { probeMedia } = await import('../src/services/ffmpeg.js');
  const { events } = await import('../src/services/events.js');

  const originalFetch = globalThis.fetch;

  try {
    const paths = getJobPaths({ sessionFolder: 'sesi(25.12.2026)', jobFolder: 'uji-produksi' });
    fs.mkdirSync(paths.rawDir, { recursive: true });
    fs.mkdirSync(paths.assetsDir, { recursive: true });
    fs.mkdirSync(paths.finalDir, { recursive: true });

    const rawFile = path.join(paths.rawDir, 'source.mp4');
    await runCommand(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', rawFile
    ], { cwd: paths.jobDir, timeoutMs: 60_000 });

    const entry = (label) => ({
      title: `Judul ${label}`,
      description: `Deskripsi ${label} siap tempel dengan CTA.`,
      hashtags: ['hematlistrik', 'tipsrumah'],
      keywords: ['hemat listrik', 'tips rumah'],
      meta: {
        cover_text: `Cover ${label}`,
        audience: 'Ibu rumah tangga',
        posting_tip: 'Posting malam hari',
        notes: `Catatan ${label}`
      }
    });
    const geminiPayload = {
      platforms: {
        tiktok_affiliate: entry('TikTok'),
        ig_reels: entry('IG'),
        youtube_shorts: entry('YouTube'),
        fb_pro: entry('FB')
      }
    };

    let geminiCalls = 0;
    let elevenCalls = 0;
    let seenPrompt = '';
    globalThis.fetch = async (url, options = {}) => {
      const href = String(url);
      if (href.includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        assert.equal(options.method, 'POST');
        const headers = options.headers instanceof Headers
          ? Object.fromEntries(options.headers.entries())
          : (options.headers || {});
        assert.equal(headers['x-goog-api-key'], 'test-gemini-key');
        const body = JSON.parse(options.body);
        assert.equal(body.generationConfig.responseMimeType, 'application/json');
        assert.match(body.contents[0].parts[0].text, /Platform tujuan:/);
        seenPrompt = body.contents[0].parts[0].text;
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(geminiPayload) }] }, finishReason: 'STOP' }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (href.includes('api.elevenlabs.io')) {
        elevenCalls += 1;
        throw new Error('Alur baru tidak boleh memanggil ElevenLabs (tanpa voiceover).');
      }
      throw new Error(`Fetch tak terduga dalam test: ${href}`);
    };

    const now = new Date().toISOString();
    const id = newJobId();
    stateStore.upsertJob({
      id,
      source_url: 'https://example.test/video',
      source_platform: 'test',
      source_video_id: 'test-video-1',
      title: 'Video Uji Edit Metadata',
      creator: 'Tester',
      duration_seconds: 2,
      downloaded_at: now,
      session_key: '25.12.2026',
      session_folder: 'sesi(25.12.2026)',
      job_folder: 'uji-produksi',
      metadata_path: path.join(paths.jobDir, 'metadata.json'),
      relative_path: 'media/asset/sesi(25.12.2026)/uji-produksi/raw/source.mp4',
      local_path: rawFile,
      status: 'DOWNLOADED',
      publish_attempts: 0,
      created_at: now,
      updated_at: now
    });

    assert.ok(fs.existsSync(path.join(stateDir, 'jobs.json')), 'state harus tersimpan di STATE_DIR test');

    const result = await produceJob(id, {
      topic: 'hemat listrik',
      edit: { trimStart: 0.3, trimEnd: 1.8, muteAudio: false }
    });

    assert.equal(geminiCalls, 1);
    assert.equal(elevenCalls, 0, 'tanpa voiceover: tidak ada panggilan ElevenLabs');
    assert.match(seenPrompt, /hemat listrik/);
    assert.equal(result.job.status, 'EDITED');
    assert.equal(result.job.last_error, '');
    assert.equal(result.job.voiceover_path, undefined);
    assert.equal(result.job.platform_metadata.tiktok_affiliate.title, 'Judul TikTok');
    assert.deepEqual(result.job.platform_metadata.ig_reels.hashtags, ['#hematlistrik', '#tipsrumah']);
    assert.equal(result.job.platform_metadata.youtube_shorts.meta.cover_text, 'Cover YouTube');
    assert.equal(result.job.metadata_model, 'gemini-3.5-flash-lite');
    assert.ok(['h264_nvenc', 'libx264'].includes(result.job.render_encoder));
    assert.equal(result.job.final_video_path, path.join(paths.finalDir, 'ready_to_upload.mp4'));
    assert.equal(result.job.edit_trim_start, 0.3);
    assert.equal(result.job.edit_trim_end, 1.8);
    assert.equal(result.job.edit_mute_audio, false);
    assert.equal(result.render.attempts[0].ok, true, `encoder utama gagal: ${JSON.stringify(result.render.attempts)}`);
    assert.equal(result.sheets.synced, false);
    assert.ok(fs.existsSync(result.job.final_video_path));
    assert.ok(fs.existsSync(result.metadata.path));
    assert.ok(!fs.existsSync(path.join(paths.assetsDir, 'voiceover.mp3')));
    assert.equal(result.metadata.model, 'gemini-3.5-flash-lite');

    const media = await probeMedia(result.job.final_video_path);
    const video = media.streams.find((stream) => stream.codec_type === 'video');
    const audio = media.streams.find((stream) => stream.codec_type === 'audio');
    assert.equal(video.codec_name, 'h264');
    assert.equal(video.pix_fmt, 'yuv420p');
    assert.equal(Number(video.width), 1080);
    assert.equal(Number(video.height), 1920);
    assert.equal(audio.codec_name, 'aac');
    assert.equal(Number(audio.sample_rate), 48000);
    const duration = Number(media.format.duration);
    assert.ok(duration > 1.2 && duration < 1.9, `durasi final harus mengikuti trim 0.3-1.8 dtk (±1.5 dtk), dapat ${duration}`);

    const stored = stateStore.getJob(id);
    assert.equal(stored.status, 'EDITED');
    assert.equal(stored.final_video_path, result.job.final_video_path);
    assert.equal(stored.platform_metadata.fb_pro.title, 'Judul FB');

    const recentTypes = events.getRecent(100).map((event) => event.type);
    assert.ok(recentTypes.includes('produce.started'));
    assert.ok(recentTypes.includes('produce.metadata.ready'));
    assert.ok(recentTypes.includes('produce.completed'));
    assert.ok(recentTypes.includes('render.started'));

    const stepEvents = events.getRecent(100).filter((event) => event.type === 'produce.step' && event.jobId === id);
    for (const step of ['metadata', 'render']) {
      assert.ok(stepEvents.some((event) => event.step === step && event.status === 'completed'), `step ${step} harus selesai`);
    }
    assert.ok(!stepEvents.some((event) => event.step === 'voiceover'), 'tidak boleh ada step voiceover');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
