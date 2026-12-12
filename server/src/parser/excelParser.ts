import * as XLSX from 'xlsx';
import type { ParsedResult } from './index.js';

export function parseExcel(buffer: Buffer): ParsedResult {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const sheetName = wb.SheetNames[0];
  const rows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {
    defval: null,
  });
  return {
    kind: 'records' as const,
    rows,
    meta: { sheet: sheetName, sheets: wb.SheetNames },
  };
}
