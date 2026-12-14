import zlib from 'node:zlib';

function decodePdfLiteralString(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function extractTextFromPdfStreamContent(content: string): string[] {
  const chunks: string[] = [];
  // Extract text inside BT ... ET blocks using Tj and TJ operators
  const tjMatches = content.matchAll(/\((?:\\.|[^\\()])*\)\s*Tj/g);
  for (const m of tjMatches) {
    const inner = m[0].replace(/\)\s*Tj$/, '').slice(1);
    const decoded = decodePdfLiteralString(inner).trim();
    if (decoded) chunks.push(decoded);
  }

  const tjArrayMatches = content.matchAll(/\[((?:\\.|[^\]])*?)\]\s*TJ/g);
  for (const m of tjArrayMatches) {
    const inner = m[1];
    const parts: string[] = [];
    for (const strMatch of inner.matchAll(/\((?:\\.|[^\\()])*\)/g)) {
      parts.push(decodePdfLiteralString(strMatch[0].slice(1, -1)));
    }
    const joined = parts.join('').trim();
    if (joined) chunks.push(joined);
  }
  return chunks;
}

/**
 * Extracts readable text from a PDF buffer (supporting uncompressed and FlateDecode streams).
 * Returns sanitized plain text capped to maxChars.
 */
export function extractTextFromPdfBuffer(pdfBuffer: Buffer, maxChars = 24000): string {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new Error('Uploaded PDF buffer is empty.');
  }
  const header = pdfBuffer.subarray(0, 8).toString('latin1');
  if (!header.includes('%PDF-')) {
    throw new Error('Invalid PDF file: missing %PDF- header.');
  }

  const rawLatin1 = pdfBuffer.toString('latin1');
  const collected: string[] = [];

  // 1. Inspect stream ... endstream blocks (decompressing FlateDecode when needed)
  const streamRegex = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(rawLatin1)) !== null) {
    const dict = match[1] || '';
    const streamBody = match[2] || '';
    let decodedStream = streamBody;

    if (/\/FlateDecode\b/.test(dict)) {
      try {
        const compressed = Buffer.from(streamBody, 'latin1');
        const inflated = zlib.inflateSync(compressed);
        decodedStream = inflated.toString('latin1');
      } catch {
        try {
          const compressed = Buffer.from(streamBody, 'latin1');
          const inflated = zlib.inflateRawSync(compressed);
          decodedStream = inflated.toString('latin1');
        } catch {
          continue;
        }
      }
    }

    const extracted = extractTextFromPdfStreamContent(decodedStream);
    if (extracted.length > 0) {
      collected.push(...extracted);
    }
  }

  // 2. Fallback: scan top-level text operators outside compressed streams
  if (collected.length === 0) {
    collected.push(...extractTextFromPdfStreamContent(rawLatin1));
  }

  const combined = collected
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7E\n]/g, ' ')
    .trim();

  if (combined.length < 20) {
    throw new Error(
      'Could not extract readable text from the uploaded PDF. Please upload a text-based PDF (not a scanned image-only PDF) or paste chapter notes.'
    );
  }

  return combined.slice(0, maxChars);
}
