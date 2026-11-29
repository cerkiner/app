import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';

async function passingTests(files) {
  const passed = [];
  const failed = [];
  for await (const { type, data } of run({ files, isolation: 'process' })) {
    if (type === 'test:pass' && !data.skip && !data.todo) passed.push(data.name);
    if (type === 'test:fail') failed.push(data.name);
  }
  assert.deepEqual(failed, [], 'The isolated test process reported failures');
  assert.ok(passed.length > 0, 'The isolated test process must execute tests');
  return passed.sort();
}

const [accepted, candidate] = process.argv.slice(2);
const files = readdirSync(accepted).filter(file => file.endsWith('.test.mjs'));
assert.ok(files.length > 0, 'The accepted checkout must supply tests');
const acceptedResults = await passingTests(files.map(file => path.join(accepted, file)));
const candidateResults = await passingTests(files.map(file => path.join(candidate, file)));
assert.deepEqual(candidateResults, acceptedResults, 'All accepted tests must run and pass against the candidate');
console.log('Verified ' + acceptedResults.length + ' accepted test results against the candidate.');
