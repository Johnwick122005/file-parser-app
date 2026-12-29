export function normalizeHeaders(
  row: Record<string, unknown>,
  snakeCase: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    let k = key.trim().replace(/\s+/g, ' ');
    if (snakeCase) {
      k = k.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    }
    const base = k || 'unnamed_field';
    let target = base;
    let suffix = 2;
    while (Object.prototype.hasOwnProperty.call(out, target)) {
      target = `${base}_${suffix}`;
      suffix += 1;
    }
    out[target] = value;
  }
  return out;
}
