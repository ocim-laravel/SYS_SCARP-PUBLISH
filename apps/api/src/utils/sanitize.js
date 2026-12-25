const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function cleanSegment(input, maxLength) {
  let value = String(input ?? '').normalize('NFKC');

  // Buang emoji, variation selector, dan zero-width joiner.
  value = value.replace(/[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu, ' ');
  // Karakter ilegal Windows + karakter kontrol.
  value = value.replace(/[<>:"/\\|?*\u0000-\u001F\u007F]/g, ' ');
  // Hanya izinkan huruf/angka Unicode, titik, underscore, dash, dan spasi.
  value = value.replace(/[^\p{L}\p{N}._\- ]/gu, ' ');
  value = value.replace(/\s+/g, '-').replace(/-+/g, '-').replace(/_+/g, '_');
  value = value.replace(/\.{2,}/g, '.');
  value = value.replace(/^[-.]+|[-.]+$/g, '');

  if (value.length > maxLength) {
    value = Array.from(value).slice(0, maxLength).join('').replace(/[-.]+$/g, '');
  }
  return value;
}

/**
 * Nama folder aman Windows: tanpa emoji, tanpa \ / : * ? " < > |,
 * bukan nama reserved (CON, PRN, NUL, dll), tanpa titik/spasi di akhir.
 */
export function sanitizeFolderName(input, { fallback = 'video', maxLength = 90 } = {}) {
  const safeMax = Math.max(8, Math.min(Number(maxLength) || 90, 120));
  let value = cleanSegment(input, safeMax);
  if (!value) value = cleanSegment(fallback, safeMax);
  if (!value) value = 'video';
  if (WINDOWS_RESERVED_NAME.test(value)) value = `video-${value}`;
  return value;
}

export function appendUniqueSuffix(baseName, suffix, maxLength = 90) {
  const safeBase = sanitizeFolderName(baseName, { maxLength });
  const safeSuffix = sanitizeFolderName(suffix, { fallback: 'id', maxLength: 20 });
  const room = Math.max(8, maxLength - safeSuffix.length - 1);
  const trimmedBase = Array.from(safeBase).slice(0, room).join('').replace(/[-.]+$/g, '') || 'video';
  return `${trimmedBase}-${safeSuffix}`;
}
