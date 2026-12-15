import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { startTestServer, TestServer } from './helpers/harness.ts';
import { MAX_PDF_UPLOAD_BYTES } from '../server/services/pdf-upload.ts';

function streamMultipartPdf(opts: {
  port: number;
  token: string;
  filename: string;
  totalPdfBytes: number;
  headerBytes?: Buffer;
  visibility?: 'public' | 'private';
}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const boundary = '----NexusPdfBoundary500MB';
    const vis = opts.visibility || 'private';
    const part1 = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="visibility"\r\n\r\n${vis}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${opts.filename}"\r\nContent-Type: application/pdf\r\n\r\n`,
      'utf8'
    );
    const closing = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const totalLength = part1.length + opts.totalPdfBytes + closing.length;

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: `/api/storage/upload-pdf?visibility=${vis}`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.token}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(totalLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = {};
          try {
            body = JSON.parse(text);
          } catch {
            body = { raw: text };
          }
          resolve({ status: res.statusCode || 0, body });
        });
      }
    );

    req.on('error', (err) => {
      // If server closes connection early on 413/400, ignore ECONNRESET after response
      reject(err);
    });

    req.write(part1);

    const header = opts.headerBytes || Buffer.from('%PDF-1.4\n%Large-Stream-Test\n', 'latin1');
    const eof = Buffer.from('\n%%EOF\n', 'latin1');
    const padChunk = Buffer.alloc(1024 * 1024, 0x20); // 1 MB reusable zero-alloc chunk

    let sent = 0;
    if (opts.totalPdfBytes <= header.length + eof.length) {
      req.write(header.subarray(0, opts.totalPdfBytes));
      req.write(closing);
      req.end();
      return;
    }

    req.write(header);
    sent += header.length;
    const targetBeforeEof = opts.totalPdfBytes - eof.length;

    const pump = () => {
      while (sent < targetBeforeEof) {
        const remaining = targetBeforeEof - sent;
        const slice = remaining >= padChunk.length ? padChunk : padChunk.subarray(0, remaining);
        sent += slice.length;
        const ok = req.write(slice);
        if (!ok) {
          req.once('drain', pump);
          return;
        }
      }
      req.write(eof);
      req.write(closing);
      req.end();
    };

    pump();
  });
}

test('500 MB PDF upload support across all 4 portals, 495 MB streaming upload, >500 MB rejection, non-PDF rejection, and authorized retrieval', async () => {
  let srv: TestServer | null = null;
  const createdFiles: string[] = [];

  try {
    srv = await startTestServer({ DATABASE_URL: '' });

    const admin = await srv.login('admin', 'Admin@Nexus2026', 'superadmin');
    const teacher = await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher');
    const student = await srv.login('student.demo', 'Student@Nexus2026', 'student');
    const parent = await srv.login('parent.demo', 'Parent@Nexus2026', 'parent');

    // 1. All 4 portals can upload valid PDFs and retrieve them
    for (const [roleName, acct] of [
      ['admin', admin],
      ['teacher', teacher],
      ['student', student],
      ['parent', parent],
    ] as const) {
      const up = await streamMultipartPdf({
        port: srv.port,
        token: acct.token,
        filename: `${roleName}-sample.pdf`,
        totalPdfBytes: 2048,
        visibility: 'private',
      });
      assert.equal(up.status, 201, `${roleName} should upload PDF`);
      assert.equal(up.body.size, 2048);
      createdFiles.push(up.body.filename);

      // Owner can retrieve
      const getOwn = await srv.request(up.body.url, {
        headers: srv.authHeaders(acct.token),
      });
      assert.equal(getOwn.status, 200);
      assert.equal(getOwn.headers.get('content-type'), 'application/pdf');
    }

    // Private PDF uploaded by student cannot be fetched by unrelated teacher (403)
    const studentFile = createdFiles[2];
    const forbiddenGet = await srv.request(`/api/storage/files/${studentFile}`, {
      headers: srv.authHeaders(teacher.token),
    });
    assert.equal(forbiddenGet.status, 403);

    // 2. Non-PDF content rejected with 400
    const badFile = await streamMultipartPdf({
      port: srv.port,
      token: teacher.token,
      filename: 'fake.pdf',
      totalPdfBytes: 512,
      headerBytes: Buffer.from('MZ\x90\x00NOTAPDF', 'latin1'),
    });
    assert.equal(badFile.status, 400);

    // 3. File > 500 MB (524,288,001 bytes = 500 MB + 1 byte) rejected with 413
    const overLimit = await streamMultipartPdf({
      port: srv.port,
      token: admin.token,
      filename: 'too-large.pdf',
      totalPdfBytes: MAX_PDF_UPLOAD_BYTES + 1,
    });
    assert.equal(overLimit.status, 413);
    assert.match(overLimit.body.error, /500 MB/);

    // 4. Actual ~500 MB (495 MB = 519,045,120 bytes) streaming PDF upload succeeds
    const largeBytes = 495 * 1024 * 1024;
    const largeRes = await streamMultipartPdf({
      port: srv.port,
      token: teacher.token,
      filename: 'large-textbook-495mb.pdf',
      totalPdfBytes: largeBytes,
      visibility: 'public',
    });
    assert.equal(largeRes.status, 201, '495 MB streaming PDF upload must succeed');
    assert.equal(largeRes.body.size, largeBytes);
    createdFiles.push(largeRes.body.filename);
  } finally {
    // Clean up test files in uploads/
    for (const fname of createdFiles) {
      const p = path.join(process.cwd(), 'uploads', path.basename(fname));
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
    if (srv) await srv.stop();
  }
});
