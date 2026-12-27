/**
 * In-place test fixture generators: binary / large inputs are generated in code,
 * not checked in, to keep the repo light and the inputs deterministic.
 */

/**
 * A minimal, structurally valid PDF for a `document` block. The xref offsets are
 * not exact; the converter never parses it (a `document` block has no upstream
 * channel and is dropped).
 */
export function generateMinimalPdfBytes(): Buffer {
  const pdf = [
    '%PDF-1.4',
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj',
    'xref',
    '0 4',
    '0000000000 65535 f ',
    '0000000009 00000 n ',
    '0000000058 00000 n ',
    '0000000115 00000 n ',
    'trailer<</Size 4/Root 1 0 R>>',
    'startxref',
    '190',
    '%%EOF',
  ].join('\n');
  return Buffer.from(pdf, 'latin1');
}

/** Deterministic filler bytes (0x41 = 'A') for "big file" assertions, e.g. no truncation. */
export function generateLargeBuffer(sizeBytes: number): Buffer {
  return Buffer.alloc(sizeBytes, 0x41);
}
