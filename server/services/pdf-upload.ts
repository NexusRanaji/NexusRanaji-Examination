import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';

export const MAX_PDF_UPLOAD_BYTES = 524_288_000; // Exact 500 MB (500 * 1024 * 1024)

export class PdfUploadError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'PdfUploadError';
  }
}

export interface StreamPdfResult {
  filename: string;
  filePath: string;
  size: number;
  visibility: 'public' | 'private';
}

function sanitizeBaseName(rawName: string | undefined): string {
  const base = path.basename(rawName || 'document.pdf', path.extname(rawName || ''));
  return (
    base
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/^_+/, '')
      .slice(0, 40) || 'document'
  );
}

/**
 * Streams a PDF upload (either multipart/form-data or application/pdf) directly to disk
 * without buffering the file in memory. Enforces exact MAX_PDF_UPLOAD_BYTES (500 MB)
 * and validates the %PDF- magic header on the first bytes received.
 */
export async function streamPdfUploadToDisk(
  req: IncomingMessage,
  uploadDir: string,
  options?: { defaultVisibility?: 'public' | 'private'; headerFilename?: string }
): Promise<StreamPdfResult> {
  const contentType = String(req.headers['content-type'] || '');
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader) {
    const declaredLen = Number(contentLengthHeader);
    // Allow small multipart header overhead (up to 64 KB) for declared Content-Length check
    const overhead = contentType.includes('multipart/form-data') ? 65536 : 0;
    if (Number.isFinite(declaredLen) && declaredLen > MAX_PDF_UPLOAD_BYTES + overhead) {
      throw new PdfUploadError(
        413,
        `File exceeds maximum 500 MB PDF upload limit (${MAX_PDF_UPLOAD_BYTES.toLocaleString()} bytes).`
      );
    }
  }

  let visibility: 'public' | 'private' = options?.defaultVisibility || 'private';
  let originalFilename = options?.headerFilename || 'document.pdf';

  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const isMultipart = contentType.toLowerCase().includes('multipart/form-data') && Boolean(boundaryMatch);
  const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : '';

  const entropy = crypto.randomBytes(12).toString('hex');
  const tempFileName = `.tmp-pdf-${Date.now()}-${entropy}.pdf`;
  const tempPath = path.join(uploadDir, tempFileName);

  await fs.promises.mkdir(uploadDir, { recursive: true });
  const writeStream = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });

  let totalFileBytes = 0;
  let checkedMagicHeader = false;
  let headerTail = Buffer.alloc(0);

  const writeChunk = (chunk: Buffer): Promise<void> =>
    new Promise((resolve, reject) => {
      if (chunk.length === 0) return resolve();

      totalFileBytes += chunk.length;
      if (totalFileBytes > MAX_PDF_UPLOAD_BYTES) {
        return reject(
          new PdfUploadError(
            413,
            `File exceeds maximum 500 MB PDF upload limit (${MAX_PDF_UPLOAD_BYTES.toLocaleString()} bytes).`
          )
        );
      }

      if (!checkedMagicHeader) {
        headerTail = Buffer.concat([headerTail, chunk.subarray(0, 16)]);
        if (headerTail.length >= 5) {
          checkedMagicHeader = true;
          if (!headerTail.subarray(0, 5).toString('latin1').startsWith('%PDF-')) {
            return reject(new PdfUploadError(400, 'Invalid file content: uploaded file must be a valid PDF (%PDF- header required).'));
          }
        }
      }

      if (!writeStream.write(chunk)) {
        writeStream.once('drain', resolve);
      } else {
        resolve();
      }
    });

  const cleanupTemp = async () => {
    try {
      writeStream.destroy();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tempPath)) await fs.promises.unlink(tempPath);
    } catch {
      // ignore
    }
  };

  try {
    if (!isMultipart) {
      // Raw binary application/pdf stream
      for await (const rawChunk of req) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        await writeChunk(buf);
      }
    } else {
      // Streaming multipart/form-data parser (handles arbitrarily large 500 MB file parts)
      const boundaryBuf = Buffer.from(`--${boundary}`, 'latin1');
      const endBoundaryBuf = Buffer.from(`\r\n--${boundary}`, 'latin1');
      let buffer = Buffer.alloc(0);
      let state: 'preamble' | 'headers' | 'file_body' | 'field_body' | 'done' = 'preamble';
      let currentFieldName = '';
      let fieldValueChunks: Buffer[] = [];
      let receivedFilePart = false;

      for await (const rawChunk of req) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        buffer = Buffer.concat([buffer, chunk]);

        let progress = true;
        while (progress && state !== 'done') {
          progress = false;

          if (state === 'preamble') {
            const idx = buffer.indexOf(boundaryBuf);
            if (idx !== -1) {
              const afterBoundary = idx + boundaryBuf.length;
              if (buffer.length >= afterBoundary + 2) {
                const suffix = buffer.subarray(afterBoundary, afterBoundary + 2).toString('latin1');
                if (suffix === '--') {
                  state = 'done';
                  break;
                }
                if (suffix === '\r\n') {
                  buffer = buffer.subarray(afterBoundary + 2);
                  state = 'headers';
                  progress = true;
                }
              }
            } else if (buffer.length > boundaryBuf.length * 2) {
              buffer = buffer.subarray(buffer.length - boundaryBuf.length);
            }
          } else if (state === 'headers') {
            const headerEnd = buffer.indexOf('\r\n\r\n');
            if (headerEnd !== -1) {
              const headerText = buffer.subarray(0, headerEnd).toString('utf8');
              buffer = buffer.subarray(headerEnd + 4);

              const nameMatch = headerText.match(/name="([^"]+)"/i);
              const fileMatch = headerText.match(/filename="([^"]*)"/i);
              currentFieldName = nameMatch ? nameMatch[1] : '';

              if (fileMatch) {
                if (receivedFilePart) {
                  throw new PdfUploadError(400, 'Only one PDF file may be uploaded per request.');
                }
                receivedFilePart = true;
                originalFilename = fileMatch[1] || originalFilename;
                state = 'file_body';
              } else {
                fieldValueChunks = [];
                state = 'field_body';
              }
              progress = true;
            }
          } else if (state === 'field_body') {
            const nextIdx = buffer.indexOf(endBoundaryBuf);
            if (nextIdx !== -1) {
              fieldValueChunks.push(buffer.subarray(0, nextIdx));
              const fieldVal = Buffer.concat(fieldValueChunks).toString('utf8').trim();
              if (currentFieldName === 'visibility' && (fieldVal === 'public' || fieldVal === 'private')) {
                visibility = fieldVal;
              }
              buffer = buffer.subarray(nextIdx + 2); // leave --boundary
              const afterBoundary = boundaryBuf.length;
              if (buffer.length >= afterBoundary + 2) {
                const suffix = buffer.subarray(afterBoundary, afterBoundary + 2).toString('latin1');
                if (suffix === '--') {
                  state = 'done';
                } else if (suffix === '\r\n') {
                  buffer = buffer.subarray(afterBoundary + 2);
                  state = 'headers';
                  progress = true;
                }
              }
            }
          } else if (state === 'file_body') {
            const nextIdx = buffer.indexOf(endBoundaryBuf);
            if (nextIdx !== -1) {
              await writeChunk(buffer.subarray(0, nextIdx));
              buffer = buffer.subarray(nextIdx + 2); // leave --boundary
              const afterBoundary = boundaryBuf.length;
              if (buffer.length >= afterBoundary + 2) {
                const suffix = buffer.subarray(afterBoundary, afterBoundary + 2).toString('latin1');
                if (suffix === '--') {
                  state = 'done';
                } else if (suffix === '\r\n') {
                  buffer = buffer.subarray(afterBoundary + 2);
                  state = 'headers';
                  progress = true;
                }
              } else {
                state = 'preamble';
              }
            } else {
              // Flush everything except the trailing endBoundaryBuf.length bytes to disk immediately
              const safeFlushLen = buffer.length - (endBoundaryBuf.length + 4);
              if (safeFlushLen > 0) {
                await writeChunk(buffer.subarray(0, safeFlushLen));
                buffer = buffer.subarray(safeFlushLen);
              }
            }
          }
        }
      }

      if (!receivedFilePart) {
        throw new PdfUploadError(400, 'No PDF file part found in multipart upload.');
      }
    }

    if (totalFileBytes === 0 || !checkedMagicHeader) {
      throw new PdfUploadError(400, 'Uploaded PDF file is empty or invalid.');
    }

    await new Promise<void>((resolve, reject) => {
      writeStream.end(() => resolve());
      writeStream.on('error', reject);
    });

    const prefix = visibility === 'private' ? 'private-' : '';
    const finalFilename = `${prefix}${sanitizeBaseName(originalFilename)}-${entropy}.pdf`;
    const finalPath = path.join(uploadDir, finalFilename);
    await fs.promises.rename(tempPath, finalPath);

    return {
      filename: finalFilename,
      filePath: finalPath,
      size: totalFileBytes,
      visibility,
    };
  } catch (err) {
    await cleanupTemp();
    throw err;
  }
}
