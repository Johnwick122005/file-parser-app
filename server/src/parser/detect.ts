/** File-type detection using magic bytes first, then MIME type and extension. */

export type DetectedKind = 'csv' | 'tsv' | 'excel' | 'json' | 'pdf' | 'docx' | 'pptx' | 'image' | 'text';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'gif']);

/** Safely extracts the lowercase file extension (without leading dot), or '' if none. */
export function extractExtension(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** Detects an image extension from magic bytes, or null if buffer is not a known image. */
export function detectImageExtension(buffer: Buffer): string | null {
  if (buffer.length < 4) return null;
  if (buffer[0] === 0x89 && buffer.subarray(1, 4).toString('latin1') === 'PNG') return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp';
  const head = buffer.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.startsWith('II*\u0000') || head.startsWith('MM\u0000*')) return 'tiff';
  return null;
}

function magicBinary(buffer: Buffer): DetectedKind | null {
  if (buffer.length < 4) return null;
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (detectImageExtension(buffer)) return 'image';
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
    // ZIP container: inspect central directory entries directly on the Buffer (no full string copy).
    if (buffer.includes('word/document.xml', 0, 'latin1')) return 'docx';
    if (buffer.includes('ppt/presentation.xml', 0, 'latin1')) return 'pptx';
    if (buffer.includes('xl/workbook.xml', 0, 'latin1')) return 'excel';
    if (buffer.includes('application/vnd.oasis.opendocument.spreadsheet', 0, 'latin1')) return 'excel';
    return null;
  }
  return null;
}

function magicText(buffer: Buffer): DetectedKind | null {
  const text = buffer.subarray(0, 8192).toString('utf8').trimStart();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) return 'json';

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3);
  if (lines.length < 2) return null;
  for (const delimiter of ['\t', ','] as const) {
    const counts = lines.map((line) => line.split(delimiter).length - 1);
    if (counts[0] >= 1 && counts.every((count) => count === counts[0])) {
      return delimiter === '\t' ? 'tsv' : 'csv';
    }
  }
  return null;
}

export function detectKind(mime: string, filename: string, buffer?: Buffer): DetectedKind {
  const binary = buffer ? magicBinary(buffer) : null;
  if (binary) return binary;

  const lowerMime = (mime || '').toLowerCase();
  const ext = extractExtension(filename);

  if (lowerMime.includes('tab-separated') || ext === 'tsv') return 'tsv';
  if (lowerMime.includes('csv') || ext === 'csv') return 'csv';
  if (lowerMime.includes('spreadsheet') || ['xlsx', 'xls', 'ods'].includes(ext)) return 'excel';
  if (lowerMime.includes('json') || ext === 'json') return 'json';
  if (lowerMime.includes('pdf') || ext === 'pdf') return 'pdf';
  if (lowerMime.includes('presentationml') || ext === 'pptx') return 'pptx';
  if (lowerMime.includes('wordprocessingml') || ext === 'docx') return 'docx';
  if (lowerMime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';

  if (buffer) {
    const text = magicText(buffer);
    if (text) return text;
  }
  return 'text';
}

export { IMAGE_EXTENSIONS };
