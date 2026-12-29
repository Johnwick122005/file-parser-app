import * as XLSX from 'xlsx';
import type { ParsedResult } from './index.js';

const MAX_ROWS = Math.max(1000, Math.trunc(Number(process.env.EXCEL_MAX_ROWS ?? 500_000) || 500_000));

export function parseExcel(buffer: Buffer): ParsedResult {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true, sheetRows: MAX_ROWS + 1 });
  if (wb.SheetNames.length === 0) {
    return { kind: 'records', rows: [], meta: { sheet: null, sheets: [] } };
  }

  const allRows: Record<string, unknown>[] = [];
  const sheetCounts: Record<string, number> = {};
  const multiSheet = wb.SheetNames.length > 1;

  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    const rows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(sheet, { defval: null });
    sheetCounts[name] = rows.length;
    for (const row of rows) {
      if (allRows.length >= MAX_ROWS) break;
      allRows.push(multiSheet ? { _sheet: name, ...row } : row);
    }
    if (allRows.length >= MAX_ROWS) break;
  }

  return {
    kind: 'records' as const,
    rows: allRows,
    meta: {
      sheet: wb.SheetNames[0],
      sheets: wb.SheetNames,
      sheetCounts,
      truncated: allRows.length >= MAX_ROWS,
    },
  };
}
