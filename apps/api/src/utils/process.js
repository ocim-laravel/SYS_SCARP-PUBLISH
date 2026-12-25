import { spawn } from 'node:child_process';

const DEFAULT_MAX_BUFFER = 20 * 1024 * 1024;
const ANSI_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]/g;

/**
 * Menjalankan executable tanpa shell (args array), sehingga path dengan spasi
 * dan karakter '&' tetap aman. Melempar Error berisi code/stdout/stderr jika exit != 0.
 *
 * onLine({ stream, line }) opsional untuk streaming log/progress real-time
 * (dipakai render FFmpeg: -progress pipe:1).
 */
export function runCommand(filePath, args = [], {
  cwd = process.cwd(),
  env,
  timeoutMs = 0,
  maxBuffer = DEFAULT_MAX_BUFFER,
  onLine
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(filePath, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const lineBuffers = { stdout: '', stderr: '' };

    const emitLine = (stream, line) => {
      if (typeof onLine !== 'function') return;
      try {
        onLine({ stream, line });
      } catch {
        // callback log tidak boleh menghentikan proses
      }
    };

    const feedLines = (stream, text) => {
      if (typeof onLine !== 'function') return;
      lineBuffers[stream] += text;
      const parts = lineBuffers[stream].split(/\r\n|\n|\r/);
      lineBuffers[stream] = parts.pop() || '';
      for (const part of parts) {
        const line = part.replace(ANSI_PATTERN, '').trim();
        if (line) emitLine(stream, line);
      }
      if (lineBuffers[stream].length > 200_000) {
        lineBuffers[stream] = lineBuffers[stream].slice(-20_000);
      }
    };

    const flushLines = () => {
      if (typeof onLine !== 'function') return;
      for (const stream of ['stdout', 'stderr']) {
        const rest = lineBuffers[stream].replace(ANSI_PATTERN, '').trim();
        lineBuffers[stream] = '';
        if (rest) emitLine(stream, rest);
      }
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      flushLines();
      fn(value);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // abaikan
        }
        const error = new Error(`Perintah melewati batas waktu ${Math.round(timeoutMs / 1000)} detik.`);
        error.code = 'ETIMEDOUT';
        error.stdout = stdout;
        error.stderr = stderr;
        finish(reject, error);
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      feedLines('stdout', text);
      if (stdout.length > maxBuffer) {
        try {
          child.kill();
        } catch {
          // abaikan
        }
        const error = new Error('Output perintah melebihi batas buffer.');
        error.code = 'EMAXBUFFER';
        error.stdout = stdout.slice(0, maxBuffer);
        error.stderr = stderr;
        finish(reject, error);
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      feedLines('stderr', text);
      if (stderr.length > maxBuffer) {
        stderr = stderr.slice(-maxBuffer);
      }
    });

    child.on('error', (error) => {
      error.stdout = stdout;
      error.stderr = stderr;
      finish(reject, error);
    });

    child.on('close', (code, signal) => {
      if (code === 0) {
        finish(resolve, { code: 0, stdout, stderr, signal: signal || null });
        return;
      }
      const error = new Error(`Perintah gagal (exit ${code ?? 'null'}): ${filePath}`);
      error.code = code;
      error.signal = signal || null;
      error.stdout = stdout;
      error.stderr = stderr;
      finish(reject, error);
    });
  });
}
