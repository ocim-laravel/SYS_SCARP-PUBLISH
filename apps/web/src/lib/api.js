export class ApiError extends Error {
  constructor(message, { code, status, details, payload } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.payload = payload;
  }
}

async function request(path, { method = 'GET', body } = {}) {
  const normalizedPath = String(path || '');
  const url = normalizedPath.startsWith('/api/')
    ? normalizedPath
    : `/api${normalizedPath.startsWith('/') ? '' : '/'}${normalizedPath}`;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  } catch {
    throw new ApiError(
      'Tidak dapat terhubung ke API lokal. Pastikan backend berjalan di port 4000 (jalankan start-suite.bat atau npm run dev).',
      { code: 'NETWORK_ERROR' }
    );
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const error = data?.error;
    throw new ApiError(error?.message || `Permintaan gagal (HTTP ${response.status}).`, {
      code: error?.code || 'HTTP_ERROR',
      status: response.status,
      details: error?.details,
      payload: data
    });
  }

  return data;
}

function upload(path, file, filename, { onProgress, onEta } = {}) {
  const normalizedPath = String(path || '');
  const url = normalizedPath.startsWith('/api/')
    ? normalizedPath
    : `/api${normalizedPath.startsWith('/') ? '' : '/'}${normalizedPath}`;
  const name = filename || file?.name || 'product_broll.bin';
  const fullUrl = `${url}?filename=${encodeURIComponent(name)}`;
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', fullUrl, true);
    xhr.setRequestHeader('Content-Type', file?.type || 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || !event.total) return;
      const percent = Math.min(100, Math.round((event.loaded / event.total) * 1000) / 10);
      const elapsedMs = Math.max(1, Date.now() - startedAt);
      const bytesPerMs = event.loaded / elapsedMs;
      const remainingBytes = Math.max(0, event.total - event.loaded);
      const etaSeconds = bytesPerMs > 0 ? remainingBytes / bytesPerMs / 1000 : null;
      onProgress?.({ percent, loaded: event.loaded, total: event.total, elapsedMs, etaSeconds });
      onEta?.(etaSeconds);
    };

    xhr.onerror = () => {
      reject(new ApiError('Tidak dapat terhubung ke API lokal untuk mengunggah file.', { code: 'NETWORK_ERROR' }));
    };

    xhr.onload = () => {
      let data = null;
      if (xhr.responseText) {
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          data = null;
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      const error = data?.error;
      reject(new ApiError(error?.message || `Unggah gagal (HTTP ${xhr.status}).`, {
        code: error?.code || 'HTTP_ERROR',
        status: xhr.status,
        details: error?.details,
        payload: data
      }));
    };

    xhr.send(file);
  });
}

export const api = {
  get: (path) => request(path),
  post: (path, body = {}) => request(path, { method: 'POST', body }),
  patch: (path, body = {}) => request(path, { method: 'PATCH', body }),
  put: (path, body = {}) => request(path, { method: 'PUT', body }),
  del: (path) => request(path, { method: 'DELETE' }),
  upload
};
