import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const pageSize = 6000;

export async function retainReviewComparison(workspace, directory, env) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const child = spawn('git', ['-C', workspace, 'diff', '--no-ext-diff', '--no-textconv', '--full-index',
    '--ignore-submodules=none', 'refs/review/base', 'HEAD', '--'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const succeeded = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  let pending = Buffer.alloc(0);
  let count = 0;
  const writePage = page => {
    const name = String(++count).padStart(4, '0') + '.patch';
    writeFileSync(path.join(directory, name), page, { mode: 0o600 });
  };
  for await (const chunk of child.stdout) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length > pageSize) {
      let boundary = pageSize;
      while (boundary > 0 && (pending[boundary] & 0xc0) === 0x80) boundary--;
      const safeEnd = boundary || pageSize;
      const end = pending.lastIndexOf(0x0a, safeEnd - 1) + 1 || safeEnd;
      writePage(pending.subarray(0, end));
      pending = pending.subarray(end);
    }
  }
  if (!await succeeded) throw new Error('Could not retain the complete review comparison');
  if (pending.length) writePage(pending);
  return { directory, count };
}
