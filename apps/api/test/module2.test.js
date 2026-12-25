import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dirname, '../../..');
const stamp = `${process.pid}-${Date.now()}`;
const sandbox = path.join(projectRoot, 'data', 'temp', `test-module2-${stamp}`);

// Env harus diatur SEBELUM modul env.js diimpor.
process.env.STATE_DIR = path.join(sandbox, 'state');
process.env.MEDIA_BASE_DIR = path.join(sandbox, 'media', 'asset');
process.env.GEMINI_API_KEY = 'test-gemini-key-module2';
process.env.ELEVENLABS_API_KEY = 'test-eleven-key-module2';
process.env.ELEVENLABS_VOICE_ID = 'test-voice-module2';
process.env.GOOGLE_SHEETS_ID = '';
process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(sandbox, 'tidak-ada.json');

const { env } = await import('../src/config/env.js');
const {
  assertEncoderAllowed,
  buildFfmpegArgs,
  loadPreset,
  resolveSubtitleInput
} = await import('../src/services/ffmpeg.js');
const {
  generateScript,
  parseScriptPayload
} = await import('../src/services/gemini.js');
const {
  classifyElevenLabsError,
  generateVoiceover,
  isLibraryVoiceRestriction,
  pickPremadeVoice
} = await import('../src/services/elevenlabs.js');
const { stateStore, newJobId } = await import('../src/services/stateStore.js');
const producer = await import('../src/services/producer.js');

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function geminiResponse(text) {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

test('preset Fase 3: parameter script, elevenlabs, transform, audio, subtitle, encoding terpisah', () => {
  const preset = loadPreset();

  assert.equal(preset.script.model, 'gemini-3.5-flash-lite');
  assert.equal(preset.script.style, 'affiliate persuasif');
  assert.equal(preset.script.targetDurationSeconds.min, 40);
  assert.equal(preset.script.targetDurationSeconds.max, 75);
  assert.equal(preset.script.targetWordCount.min, 110);
  assert.equal(preset.script.targetWordCount.max, 160);
  assert.equal(preset.script.outputFormat.type, 'json');
  assert.deepEqual(preset.script.outputFormat.schema.required, ['script_text', 'segments']);
  assert.ok(preset.script.promptTemplate.includes('Durasi target'));

  assert.equal(preset.elevenlabs.modelId, 'eleven_multilingual_v2');
  assert.equal(preset.elevenlabs.stability, 0.5);
  assert.equal(preset.elevenlabs.similarityBoost, 0.75);

  assert.equal(preset.transform.zoom, 1.12);
  assert.equal(preset.visual_transform.zoom_scale, 1.12);
  assert.equal(preset.visual_transform.color_tweak, 'eq=brightness=0.02:contrast=1.05:saturation=1.08');
  assert.equal(preset.trim_end_seconds, 3.5);
  assert.equal(preset.subtitle_style.BorderStyle, 3);
  assert.equal(preset.subtitle_style.MarginV, 180);
  assert.equal(preset.subtitle.borderStyle, 3);
  assert.ok(preset.transform.eq.brightness !== undefined && preset.transform.eq.contrast !== undefined && preset.transform.eq.saturation !== undefined);

  assert.equal(preset.audio.normalization.enabled, true);
  assert.equal(preset.audio.normalization.filter, 'loudnorm');
  assert.equal(preset.audio.bgm.enabled, true);
  assert.ok(preset.audio.bgm.file && preset.audio.bgm.volume > 0);

  assert.deepEqual(preset.subtitle.priority, ['ass', 'srt']);
  assert.equal(preset.subtitle.bold, true);
  assert.ok(preset.subtitle.outline >= 1 && preset.subtitle.shadow >= 1);

  assert.equal(preset.encoding.codec, 'h264_nvenc');
  assert.equal(preset.encoding.fallbackCodec, 'libx264');
  assert.equal(preset.encoding.preset, 'p4');
  assert.equal(preset.encoding.cq, 23);
  assert.equal(preset.encoding.pixelFormat, 'yuv420p');
  assert.equal(preset.encoding.audioSampleRate, 48000);
  assert.equal(preset.encoding.faststart, true);
  assert.equal(preset.encoding.disallowAv1, true);
  assert.equal(preset.encoders.h264_nvenc.preset, 'p4');
  assert.equal(preset.encoders.h264_nvenc.cq, 23);
});

test('ffmpeg args: transform zoom+eq, loudnorm+BGM amix, subtitle SRT force_style, AV1 ditolak', () => {
  const preset = loadPreset();
  const cwd = path.join(env.projectRoot, 'media', 'asset', 'sesi(25.12.2026)', 'contoh job & spasi');

  const bgmArgs = buildFfmpegArgs({
    preset,
    cwd,
    rawInput: 'raw/source.mp4',
    voiceInput: 'assets/voiceover.mp3',
    bgmInput: 'assets/bgm.mp3',
    captionsAssPath: 'assets/captions.ass',
    outputPath: 'final/ready_to_upload.mp4',
    encoder: 'h264_nvenc'
  }).join(' ');
  assert.ok(bgmArgs.includes('scale=1210:2150:force_original_aspect_ratio=increase'));
  assert.ok(bgmArgs.includes('crop=1080:1920'));
  assert.ok(bgmArgs.includes('eq=brightness=0.02:contrast=1.05:saturation=1.08'));
  assert.ok(bgmArgs.includes('subtitles=assets/captions.ass'));
  assert.ok(bgmArgs.includes('-af loudnorm=I=-16:TP=-1.5:LRA=11') || bgmArgs.includes('[1:a:0]loudnorm=I=-16:TP=-1.5:LRA=11[voice]'));
  assert.ok(bgmArgs.includes('[2:a:0]volume=0.12[bgm]'));
  assert.ok(bgmArgs.includes('amix=inputs=2:duration=first:dropout_transition=2[aout]'));
  assert.ok(bgmArgs.includes('-map [aout]'));
  assert.ok(!bgmArgs.includes('-map 0:a'), 'audio asli video sumber tidak boleh dipetakan');
  assert.ok(bgmArgs.includes('-c:v h264_nvenc'));
  assert.ok(bgmArgs.includes('-pix_fmt yuv420p'));
  assert.ok(bgmArgs.includes('-ar 48000'));
  assert.ok(bgmArgs.includes('-shortest'));
  assert.ok(bgmArgs.includes('-movflags +faststart'));
  assert.ok(bgmArgs.includes('-map_metadata -1'));
  assert.ok(bgmArgs.includes('-fflags +bitexact'));

  const srtArgs = buildFfmpegArgs({
    preset,
    cwd,
    rawInput: 'raw/source.mp4',
    voiceInput: 'assets/voiceover.mp3',
    captionsSrtPath: 'assets/captions.srt',
    outputPath: 'final/ready_to_upload.mp4',
    encoder: 'libx264'
  }).join(' ');
  assert.ok(srtArgs.includes("subtitles=assets/captions.srt:force_style='FontName=Arial,FontSize=20,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000"));
  assert.ok(srtArgs.includes('-af loudnorm=I=-16:TP=-1.5:LRA=11'));
  assert.ok(!srtArgs.includes('amix'), 'tanpa BGM tidak boleh memakai amix');

  assert.throws(() => assertEncoderAllowed(preset, 'libsvtav1'), (error) => error.code === 'ENCODER_NOT_ALLOWED');
  assert.throws(() => assertEncoderAllowed(preset, 'av1_nvenc'), (error) => error.code === 'ENCODER_NOT_ALLOWED');
  assert.throws(() => buildFfmpegArgs({
    preset, cwd, rawInput: 'raw/source.mp4', voiceInput: 'assets/voiceover.mp3',
    captionsAssPath: 'assets/captions.ass', outputPath: 'final/x.mp4', encoder: 'libaom-av1'
  }), (error) => error.code === 'ENCODER_NOT_ALLOWED');
  assert.equal(assertEncoderAllowed(preset, 'h264_nvenc'), true);
  assert.equal(assertEncoderAllowed(preset, 'libx264'), true);

  // Alur baru TANPA voiceover: audio asli dipertahankan, trim & mute didukung.
  const editArgs = buildFfmpegArgs({
    preset, cwd, rawInput: 'raw/source.mp4', outputPath: 'final/out.mp4', encoder: 'h264_nvenc',
    edit: { trimStart: 1.5, trimEnd: 6, muteAudio: false, sourceHasAudio: true }
  }).join(' ');
  assert.ok(editArgs.includes('-ss 1.5'), 'trimStart harus menjadi input seek');
  assert.ok(editArgs.includes('-t 4.5'), 'durasi output harus trimEnd - trimStart');
  assert.ok(editArgs.includes('-map 0:a:0'), 'audio asli video sumber harus dipetakan');
  assert.ok(!editArgs.includes('-stream_loop -1 -i raw/source.mp4'), 'video sumber tidak boleh di-loop tanpa voiceover');
  assert.ok(!editArgs.includes('assets/captions.ass'), 'tanpa subtitle bila tidak diminta');

  const muteArgs = buildFfmpegArgs({
    preset, cwd, rawInput: 'raw/source.mp4', outputPath: 'final/out.mp4', encoder: 'h264_nvenc',
    edit: { muteAudio: true, sourceHasAudio: true }
  }).join(' ');
  assert.ok(muteArgs.includes('anullsrc=channel_layout=stereo:sample_rate=48000'), 'mute memakai audio senyap');
  assert.ok(muteArgs.includes('-map 1:a:0'), 'audio senyap dipetakan sebagai output');
  assert.ok(muteArgs.includes('-shortest'));

  const bgmEditArgs = buildFfmpegArgs({
    preset, cwd, rawInput: 'raw/source.mp4', bgmInput: 'assets/bgm.mp3', outputPath: 'final/out.mp4', encoder: 'h264_nvenc',
    edit: { muteAudio: false, sourceHasAudio: true }
  }).join(' ');
  assert.ok(bgmEditArgs.includes('[0:a:0]loudnorm=I=-16:TP=-1.5:LRA=11[voice]'), 'audio sumber dinormalisasi sebelum mix BGM');
  assert.ok(bgmEditArgs.includes('[1:a:0]volume=0.12[bgm]'));
  assert.ok(bgmEditArgs.includes('[voice][bgm]amix=inputs=2:duration=first:dropout_transition=2[aout]'));
  assert.ok(!bgmEditArgs.includes('-map 0:a'));

  // Prioritas subtitle .ass lalu .srt
  const captionDir = path.join(sandbox, 'caption-priority');
  fs.mkdirSync(path.join(captionDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(captionDir, 'assets', 'captions.ass'), '[Script Info]\n');
  fs.writeFileSync(path.join(captionDir, 'assets', 'captions.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHalo\n');
  assert.equal(resolveSubtitleInput(preset, captionDir).type, 'ass');
  fs.rmSync(path.join(captionDir, 'assets', 'captions.ass'));
  assert.equal(resolveSubtitleInput(preset, captionDir).type, 'srt');
  fs.rmSync(path.join(captionDir, 'assets', 'captions.srt'));
  assert.equal(resolveSubtitleInput(preset, captionDir), null);
});

test('gemini: format lama tetap didukung, auto-retry maksimal 2 kali saat JSON tidak valid', async () => {
  const legacy = parseScriptPayload(JSON.stringify({ naskah: 'Naskah lama', captions: [{ start: 0, end: 1, text: 'Halo' }] }));
  assert.equal(legacy.script_text, 'Naskah lama');
  assert.equal(legacy.segments.length, 1);

  const preset = structuredClone(loadPreset());
  const originalFetch = globalThis.fetch;
  const valid = JSON.stringify({
    script_text: 'Hook affiliate singkat. Isi bermanfaat. Cek tautan di bio.',
    segments: [
      { start: 0, end: 2, text: 'Hook affiliate singkat' },
      { start: 2, end: 4, text: 'Isi bermanfaat' },
      { start: 4, end: 6, text: 'Cek tautan di bio' }
    ]
  });

  try {
    const replies = ['bukan json sama sekali', JSON.stringify({ script_text: 'Tanpa segmen', segments: [] }), valid];
    const requests = [];
    globalThis.fetch = async (url, options = {}) => {
      requests.push({ url: String(url), options });
      return geminiResponse(replies[Math.min(requests.length - 1, replies.length - 1)]);
    };

    const result = await generateScript({ job: { id: 'job-retry-1', title: 'Judul', caption_src: 'Caption sumber' }, preset });
    assert.equal(requests.length, 3, '1 percobaan awal + 2 retry');
    assert.equal(result.attempts, 3);
    assert.equal(result.script_text, 'Hook affiliate singkat. Isi bermanfaat. Cek tautan di bio.');
    assert.equal(result.segments.length, 3);
    assert.equal(result.model, 'gemini-3.5-flash-lite');

    const headers = requests[0].options.headers instanceof Headers
      ? Object.fromEntries(requests[0].options.headers.entries())
      : requests[0].options.headers;
    assert.equal(headers['x-goog-api-key'], 'test-gemini-key-module2');
    const firstBody = JSON.parse(requests[0].options.body);
    assert.match(firstBody.contents[0].parts[0].text, /Durasi target: 40-75 detik/);
    assert.equal(firstBody.generationConfig.responseMimeType, 'application/json');
    assert.equal(firstBody.generationConfig.responseSchema.type, 'OBJECT');
    assert.match(JSON.parse(requests[1].options.body).contents[0].parts[0].text, /PERBAIKAN 1\/2/);

    // Selalu tidak valid -> berhenti setelah 3 percobaan total.
    let alwaysCalls = 0;
    globalThis.fetch = async () => {
      alwaysCalls += 1;
      return geminiResponse('{"script_text":"Ada tapi tanpa segmen"}');
    };
    await assert.rejects(
      () => generateScript({ job: { id: 'job-retry-2', title: 'Judul' }, preset }),
      (error) => error.code === 'GEMINI_BAD_RESPONSE' && /3 percobaan/.test(error.message)
    );
    assert.equal(alwaysCalls, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('elevenlabs: parameter dari preset, auth/quota tidak retry, rate-limit retry lalu sukses', async () => {
  const preset = structuredClone(loadPreset());
  preset.elevenlabs.retryDelayMs = 0;
  const originalFetch = globalThis.fetch;
  const outputPath = path.join(sandbox, 'eleven', 'voiceover.mp3');
  const audioBytes = Buffer.from('ID3-dummy-audio-elevenlabs');

  try {
    let calls = [];
    globalThis.fetch = async (url, options = {}) => {
      calls.push({ url: String(url), options });
      return new Response(audioBytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };

    const result = await generateVoiceover({ text: 'Halo ini naskah voiceover.', outputPath, preset, jobId: 'job-vo-1' });
    assert.equal(calls.length, 1);
    assert.equal(result.attempts, 1);
    assert.equal(result.voiceId, 'test-voice-module2');
    assert.equal(result.modelId, 'eleven_multilingual_v2');
    assert.equal(fs.readFileSync(outputPath).length, audioBytes.length);
    assert.match(calls[0].url, /\/v1\/text-to-speech\/test-voice-module2\?output_format=mp3_44100_128$/);
    assert.equal(calls[0].options.headers['xi-api-key'], 'test-eleven-key-module2');
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.text, 'Halo ini naskah voiceover.');
    assert.equal(body.model_id, 'eleven_multilingual_v2');
    assert.equal(body.voice_settings.stability, 0.5);
    assert.equal(body.voice_settings.similarity_boost, 0.75);

    // API key salah -> jelas, tanpa retry.
    let authCalls = 0;
    globalThis.fetch = async () => {
      authCalls += 1;
      return new Response(JSON.stringify({ detail: { status: 'invalid_api_key', message: 'Invalid API key' } }), {
        status: 401, headers: { 'Content-Type': 'application/json' }
      });
    };
    await assert.rejects(
      () => generateVoiceover({ text: 'Tes', outputPath, preset }),
      (error) => error.code === 'ELEVENLABS_AUTH_ERROR' && /API key ElevenLabs salah/.test(error.message)
    );
    assert.equal(authCalls, 1);

    // Kuota habis -> jelas, tanpa retry.
    let quotaCalls = 0;
    globalThis.fetch = async () => {
      quotaCalls += 1;
      return new Response(JSON.stringify({ detail: { status: 'quota_exceeded', message: 'Quota exceeded' } }), {
        status: 402, headers: { 'Content-Type': 'application/json' }
      });
    };
    await assert.rejects(
      () => generateVoiceover({ text: 'Tes', outputPath, preset }),
      (error) => error.code === 'ELEVENLABS_QUOTA_EXCEEDED' && /Kuota\/kredit ElevenLabs habis/.test(error.message)
    );
    assert.equal(quotaCalls, 1);

    // Rate limit 429 -> retry lalu sukses.
    let retryCalls = 0;
    globalThis.fetch = async () => {
      retryCalls += 1;
      if (retryCalls === 1) {
        return new Response(JSON.stringify({ detail: { status: 'rate_limit_exceeded', message: 'Too many requests' } }), {
          status: 429, headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(audioBytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };
    const retried = await generateVoiceover({ text: 'Tes retry', outputPath, preset });
    assert.equal(retryCalls, 2);
    assert.equal(retried.attempts, 2);

    assert.equal(classifyElevenLabsError(403, {}).code, 'ELEVENLABS_AUTH_ERROR');
    assert.equal(classifyElevenLabsError(503, {}).retryable, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('elevenlabs akun gratis: library voice (HTTP 402) otomatis fallback ke premade voice', async () => {
  const preset = structuredClone(loadPreset());
  preset.elevenlabs.retryDelayMs = 0;
  preset.elevenlabs.voiceId = 'library-voice-free-blocked';
  const originalFetch = globalThis.fetch;
  const outputPath = path.join(sandbox, 'eleven', 'voiceover-free.mp3');
  const audioBytes = Buffer.from('ID3-free-plan-audio');
  const libraryError = {
    detail: {
      status: 'payment_required',
      message: 'Free users cannot use library voices via the API. Please upgrade your subscription to use this voice.'
    }
  };
  assert.equal(isLibraryVoiceRestriction(402, libraryError), true);
  assert.equal(classifyElevenLabsError(402, libraryError).code, 'ELEVENLABS_LIBRARY_VOICE_FREE');
  assert.equal(pickPremadeVoice([
    { voice_id: 'lib-1', category: 'professional', name: 'Library' },
    { voice_id: 'other-premade', category: 'premade', name: 'Other' },
    { voice_id: 'EXAVITQu4vr4xnSDxMaL', category: 'premade', name: 'Sarah' }
  ]).voice_id, 'EXAVITQu4vr4xnSDxMaL');

  try {
    const calls = [];
    globalThis.fetch = async (url, options = {}) => {
      const requestUrl = String(url);
      calls.push({ url: requestUrl, method: options.method || 'GET' });
      if (requestUrl.endsWith('/voices')) {
        return new Response(JSON.stringify({
          voices: [
            { voice_id: 'library-voice-free-blocked', category: 'professional', name: 'Library ID' },
            { voice_id: 'generic-premade', category: 'premade', name: 'Generic Premade' },
            { voice_id: 'EXAVITQu4vr4xnSDxMaL', category: 'premade', name: 'Sarah' }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (requestUrl.includes('/text-to-speech/library-voice-free-blocked')) {
        return new Response(JSON.stringify(libraryError), {
          status: 402, headers: { 'Content-Type': 'application/json' }
        });
      }
      if (requestUrl.includes('/text-to-speech/EXAVITQu4vr4xnSDxMaL')) {
        return new Response(audioBytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      return new Response(JSON.stringify({ detail: 'unexpected voice' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    };

    const result = await generateVoiceover({ text: 'Tes akun gratis.', outputPath, preset, jobId: 'job-free-voice' });
    assert.equal(calls.length, 3);
    assert.match(calls[0].url, /text-to-speech\/library-voice-free-blocked/);
    assert.match(calls[1].url, /\/voices$/);
    assert.match(calls[2].url, /text-to-speech\/EXAVITQu4vr4xnSDxMaL/);
    assert.equal(result.voiceId, 'EXAVITQu4vr4xnSDxMaL');
    assert.equal(result.attempts, 1, 'fallback voice tidak dihitung sebagai retry error');
    assert.equal(fs.readFileSync(outputPath).length, audioBytes.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('producer modular: script -> SCRIPT_READY, PATCH naskah regenerate caption, validasi langkah', async () => {
  const originalFetch = globalThis.fetch;
  let geminiCalls = 0;
  const naskah = 'Hook affiliate singkat. Isi bermanfaat untuk penonton. Cek tautan di bio sekarang.';
  try {
    globalThis.fetch = async () => {
      geminiCalls += 1;
      return geminiResponse(JSON.stringify({
        script_text: naskah,
        segments: [
          { start: 0, end: 2, text: 'Hook affiliate singkat' },
          { start: 2, end: 5, text: 'Isi bermanfaat untuk penonton' },
          { start: 5, end: 8, text: 'Cek tautan di bio sekarang' }
        ]
      }));
    };

    const jobId = newJobId();
    const sessionFolder = 'sesi(25.12.2026)';
    const jobFolder = 'uji-modul2';
    const jobDir = path.join(env.mediaBaseDir, sessionFolder, jobFolder);
    fs.mkdirSync(path.join(jobDir, 'raw'), { recursive: true });
    const rawFile = path.join(jobDir, 'raw', 'source.mp4');
    fs.writeFileSync(rawFile, 'dummy-video');
    const now = new Date().toISOString();
    stateStore.upsertJob({
      id: jobId,
      source_url: 'https://contoh.test/video',
      source_platform: 'youtube',
      title: 'Video Uji Modul 2',
      caption_src: 'Caption sumber',
      session_key: '25.12.2026',
      session_folder: sessionFolder,
      job_folder: jobFolder,
      relative_path: `media/asset/${sessionFolder}/${jobFolder}/raw/source.mp4`,
      local_path: rawFile,
      status: 'DOWNLOADED',
      publish_attempts: 0,
      created_at: now,
      updated_at: now
    });

    // Legacy: endpoint /script (naskah + subtitle) tetap tersedia untuk kompatibilitas API lama.
    const scriptResult = await producer.runScriptStep(jobId, { topic: 'fokus promo' });
    assert.equal(geminiCalls, 1);
    assert.equal(scriptResult.job.status, 'SCRIPT_READY');
    assert.equal(scriptResult.job.naskah, naskah);
    assert.equal(scriptResult.job.script_model, 'gemini-3.5-flash-lite');
    assert.equal(scriptResult.captions.count, 3);
    assert.ok(fs.existsSync(scriptResult.captions.assPath));
    assert.ok(fs.existsSync(scriptResult.captions.srtPath));
    assert.ok(fs.existsSync(scriptResult.captions.naskahPath));
    assert.ok(fs.existsSync(scriptResult.captions.scriptJsonPath));
    assert.match(fs.readFileSync(scriptResult.captions.assPath, 'utf8'), /Style: Default,Arial,64,&H00FFFFFF,&H000000FF,&H00000000,&H80000000&,-1,0,0,0,100,100,0,0,3,5,1,2,80,80,180,1/);
    assert.match(fs.readFileSync(scriptResult.captions.srtPath, 'utf8'), /Hook affiliate singkat/);

    const queue = JSON.parse(fs.readFileSync(stateStore.files.queue, 'utf8'));
    assert.equal(queue.jobs.find((job) => job.id === jobId).status, 'SCRIPT_READY');
    const fallback = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'sheets_fallback.json'), 'utf8'));
    assert.equal(fallback.rows.find((row) => row.job_id === jobId).status, 'SCRIPT_READY');

    // PATCH naskah manual (legacy) -> regenerate captions tanpa memanggil Gemini.
    const manualText = 'Naskah editan manual. Kalimat kedua yang lebih panjang untuk caption. CTA jelas di akhir.';
    const edited = await producer.updateScriptManual(jobId, { script_text: manualText });
    assert.equal(geminiCalls, 1, 'edit manual tidak boleh memanggil Gemini');
    assert.equal(edited.job.status, 'SCRIPT_READY');
    assert.equal(edited.job.naskah, manualText);
    assert.equal(edited.job.script_edited, true);
    assert.ok(edited.captions.count >= 2);
    assert.equal(fs.readFileSync(edited.captions.naskahPath, 'utf8').trim(), manualText);
    const srt = fs.readFileSync(edited.captions.srtPath, 'utf8');
    assert.ok(srt.includes('Naskah editan manual'));
    assert.ok(!srt.includes('Hook affiliate singkat'), 'caption lama harus terganti');
    const scriptJson = JSON.parse(fs.readFileSync(edited.captions.scriptJsonPath, 'utf8'));
    assert.equal(scriptJson.kind, 'manual-edit');
    assert.equal(scriptJson.script_text, manualText);

    await assert.rejects(() => producer.updateScriptManual(jobId, { script_text: '   ' }), (error) => error.code === 'EMPTY_SCRIPT');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('alur baru: metadata AI 4 platform (judul/deskripsi/hashtag/meta) + edit manual tanpa voiceover', async () => {
  const originalFetch = globalThis.fetch;
  let geminiCalls = 0;
  const platformEntry = (label) => ({
    title: `Judul ${label}`,
    description: `Deskripsi ${label} siap tempel.`,
    hashtags: ['hematlistrik', '#tipsrumah', 'hemat energi'],
    keywords: ['hemat listrik', 'tips rumah'],
    meta: {
      cover_text: `Cover ${label}`,
      audience: 'Ibu rumah tangga',
      posting_tip: 'Posting malam hari',
      notes: `Catatan ${label}`
    }
  });
  const metadataPayload = {
    platforms: {
      tiktok_affiliate: platformEntry('TikTok'),
      ig_reels: platformEntry('IG'),
      youtube_shorts: platformEntry('YouTube'),
      fb_pro: platformEntry('FB')
    }
  };

  try {
    let requestPrompt = '';
    globalThis.fetch = async (url, options = {}) => {
      geminiCalls += 1;
      const body = JSON.parse(options.body);
      requestPrompt = body.contents[0].parts[0].text;
      return geminiResponse(JSON.stringify(metadataPayload));
    };

    const jobId = newJobId();
    const sessionFolder = 'sesi(25.12.2026)';
    const jobFolder = 'uji-metadata';
    const jobDir = path.join(env.mediaBaseDir, sessionFolder, jobFolder);
    fs.mkdirSync(path.join(jobDir, 'raw'), { recursive: true });
    const now = new Date().toISOString();
    stateStore.upsertJob({
      id: jobId,
      source_url: 'https://contoh.test/video-meta',
      source_platform: 'tiktok',
      title: 'Video Uji Metadata',
      creator: 'Tester',
      caption_src: 'Caption sumber tentang hemat listrik.',
      session_key: '25.12.2026',
      session_folder: sessionFolder,
      job_folder: jobFolder,
      relative_path: `media/asset/${sessionFolder}/${jobFolder}/raw/source.mp4`,
      local_path: path.join(jobDir, 'raw', 'source.mp4'),
      status: 'DOWNLOADED',
      publish_attempts: 0,
      created_at: now,
      updated_at: now
    });

    const result = await producer.runMetadataStep(jobId, { topic: 'hemat listrik' });
    assert.equal(geminiCalls, 1);
    assert.match(requestPrompt, /Platform tujuan:/);
    assert.match(requestPrompt, /TikTok Affiliate/);
    assert.match(requestPrompt, /hemat listrik/);
    assert.equal(result.job.status, 'SCRIPT_READY');
    assert.equal(Object.keys(result.job.platform_metadata).length, 4);
    assert.equal(result.job.platform_metadata.tiktok_affiliate.title, 'Judul TikTok');
    assert.equal(result.job.platform_metadata.youtube_shorts.title, 'Judul YouTube');
    assert.deepEqual(result.job.platform_metadata.tiktok_affiliate.hashtags, ['#hematlistrik', '#tipsrumah', '#hematenergi']);
    assert.deepEqual(result.job.platform_metadata.tiktok_affiliate.keywords, ['hemat listrik', 'tips rumah']);
    assert.equal(result.job.platform_metadata.ig_reels.meta.cover_text, 'Cover IG');
    assert.equal(result.job.metadata_model, 'gemini-3.5-flash-lite');
    assert.ok(fs.existsSync(result.metadata.path));
    const metadataFile = JSON.parse(fs.readFileSync(result.metadata.path, 'utf8'));
    assert.equal(metadataFile.platforms.fb_pro.title, 'Judul FB');
    assert.match(result.job.naskah, /Judul TikTok/);
    assert.ok(!result.job.voiceover_path, 'alur baru tidak membuat voiceover');
    assert.ok(!fs.existsSync(path.join(jobDir, 'assets', 'voiceover.mp3')));

    const fallback = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'sheets_fallback.json'), 'utf8'));
    assert.equal(fallback.rows.find((row) => row.job_id === jobId).status, 'SCRIPT_READY');

    // Edit manual sebagian platform: platform lain tetap, tanpa memanggil Gemini.
    const manual = await producer.updateMetadataManual(jobId, {
      platforms: {
        tiktok_affiliate: {
          title: 'Judul Manual TikTok',
          description: 'Deskripsi manual yang lebih singkat.',
          hashtags: ['hemat', 'promo'],
          keywords: ['hemat listrik'],
          meta: { cover_text: 'Cover Manual', audience: 'Anak kos', posting_tip: 'Sore', notes: 'Manual' }
        }
      }
    });
    assert.equal(geminiCalls, 1, 'edit manual tidak boleh memanggil Gemini');
    assert.equal(manual.job.platform_metadata.tiktok_affiliate.title, 'Judul Manual TikTok');
    assert.deepEqual(manual.job.platform_metadata.tiktok_affiliate.hashtags, ['#hemat', '#promo']);
    assert.equal(manual.job.platform_metadata.ig_reels.title, 'Judul IG', 'platform lain harus dipertahankan');
    assert.equal(manual.job.metadata_edited, true);
    assert.equal(manual.job.status, 'SCRIPT_READY');

    await assert.rejects(() => producer.updateMetadataManual(jobId, {}), (error) => error.code === 'METADATA_REQUIRED');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
