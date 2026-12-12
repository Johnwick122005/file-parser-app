/** File-type detection using magic bytes first, then MIME type and extension. */

export type DetectedKind = 'csv' | 'tsv' | 'excel' | 'json' | 'pdf' | 'docx' | 'image' | 'text';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'gif']);

function magicBinary(buffer: Buffer): DetectedKind | null {
  if (buffer.length < 4) return null;
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buffer[0] === 0x89 && buffer.subarray(1, 4).toString('latin1') === 'PNG') return 'image';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image';
  const head = buffer.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image';
  if (head.startsWith('II*\u0000') || head.startsWith('MM\u0000*')) return 'image';
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
    // ZIP container: inspect the central directory names in the raw bytes.
    const zip = buffer.toString('latin1');
    if (zip.includes('word/document.xml')) return 'docx';
    if (zip.includes('xl/workbook.xml')) return 'excel';
    // ODS is also a ZIP container; its first `mimetype` entry identifies the spreadsheet.
    if (zip.includes('application/vnd.oasis.opendocument.spreadsheet')) return 'excel';
    // Unknown ZIP container: let MIME/extension decide instead of assuming Excel.
    return null;
  }
  return null;
}

function magicText(buffer: Buffer): DetectedKind | null {
  const text = buffer.subarray(0, 8192).toString('utf8').trimStart();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) return 'json';

  // Delimited text has no magic bytes. Only accept it when several lines have an
  // identical delimiter count — a prose sentence with commas/tabs must stay a document.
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

  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (mime.includes('tab-separated') || ext === 'tsv') return 'tsv';
  if (mime.includes('csv') || ext === 'csv') return 'csv';
  // ODS documents are handled by the Excel/SheetJS parser (they are ZIP spreadsheets).
  if (mime.includes('spreadsheet') || ['xlsx', 'xls', 'ods'].includes(ext)) return 'excel';
  if (mime.includes('json') || ext === 'json') return 'json';
  if (mime.includes('pdf') || ext === 'pdf') return 'pdf';
  if (mime.includes('word') || ['docx', 'doc'].includes(ext)) return 'docx';
  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';

  if (buffer) {
    const text = magicText(buffer);
    if (text) return text;
  }
  return 'text';
}

export { IMAGE_EXTENSIONS };
