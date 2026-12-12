/** Generates a tiny XLSX sample for parser smoke tests. */
import * as XLSX from 'xlsx';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const out = path.join(root, 'samples', 'people.xlsx');

const sheet = XLSX.utils.aoa_to_sheet([
  ['Full Name', 'Amount', 'Email'],
  ['Dave Brown', 12.5, 'dave@example.com'],
  ['Eve White', 30, 'eve@example.com'],
]);
const book = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(book, sheet, 'People');
XLSX.writeFile(book, out);
console.log(`Wrote ${out}`);
