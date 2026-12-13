import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** A bounded first-page rendering also works for scanned papers without a text layer. */
export async function verifyPdf(file: string): Promise<void> {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const size = fs.fstatSync(fd).size;
    const header = Buffer.alloc(8);
    const tail = Buffer.alloc(Math.min(size, 1024));
    fs.readSync(fd, header, 0, header.length, 0);
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    if (!/^%PDF-\d\.\d/.test(header.toString('latin1')) || !/%%EOF\s*$/.test(tail.toString('latin1'))) {
      throw new Error('Invalid or truncated PDF');
    }
  } finally {
    fs.closeSync(fd);
  }
  const limits = {
    timeout: 5000, killSignal: 'SIGKILL' as const, maxBuffer: 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' }, encoding: 'buffer' as const,
  };
  try {
    const info = await run('pdfinfo', [file], limits);
    if (!/^Pages:\s+[1-9]\d*\s*$/m.test(info.stdout.toString()) || /error:/i.test(info.stderr.toString())) {
      throw new Error('No readable PDF pages');
    }
    const page = await run('pdftoppm', ['-f', '1', '-l', '1', '-scale-to', '256', '-singlefile', file], limits);
    if (!/^P6\s+\d+\s+\d+\s+255\s/.test(page.stdout.toString('ascii', 0, 32)) || /error:/i.test(page.stderr.toString())) {
      throw new Error('Could not render PDF page 1');
    }
  } catch (error) {
    const cause = error as NodeJS.ErrnoException;
    throw new Error('PDF unverified (requires Poppler pdfinfo and pdftoppm): ' + (cause.code ?? cause.message));
  }
}
