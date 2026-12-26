#!/usr/bin/env node
// Bundle-size budget for @bugcapsule/web (BC-ENT-036). Bundles the BUILT
// entry (packages/web/dist/index.js) the way an app's bundler would
// (ESM, browser, minified, everything reachable included), gzips it, and
// fails when it exceeds the committed budget in bundle-size-budget.json.
//
//   node scripts/check-bundle-size.mjs           check (run by npm test)
//   node scripts/check-bundle-size.mjs --update  set the budgets to the current sizes + 10 %
//
// Raise the budget only on purpose, in the same change that grows the SDK.
//
// The optional Experience Analytics entries are measured as what they ADD to
// an app that already ships the core SDK (they import it): core + entry,
// minus core. `@bugcapsule/web/experience` is measured with the recording
// entry left out (it is a dynamic import, i.e. a separate lazy chunk);
// `@bugcapsule/web/experience-recording` is measured on top of both.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'packages/web/dist/index.js');
const budgetFile = path.join(root, 'scripts/bundle-size-budget.json');

if (!existsSync(entry)) {
  console.error(`bundle size: ${path.relative(root, entry)} is missing; run "npm run build" first`);
  process.exit(1);
}

const kib = (n) => `${(n / 1024).toFixed(1)} KiB`;
const experienceEntry = path.join(root, 'packages/web/dist/experience/index.js');
const recordingEntry = path.join(root, 'packages/web/dist/experience-recording/index.js');

/** Minified + gzip size of a bundle of `files` (re-exported together); the lazy recording import optionally kept external. */
function measure(files, { externalRecording = false } = {}) {
  const contents = files.map((f) => `export * from ${JSON.stringify(f)};`).join('\n');
  const out = buildSync({
    stdin: { contents, resolveDir: root, loader: 'js' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    logLevel: 'silent',
    external: externalRecording ? ['*/experience-recording/index.js'] : [],
  });
  const code = out.outputFiles[0].contents;
  return { gzip: gzipSync(code, { level: 9 }).length, minified: code.length };
}

const core = measure([entry]);
const sizes = { '@bugcapsule/web': core };
if (existsSync(experienceEntry) && existsSync(recordingEntry)) {
  const withEa = measure([entry, experienceEntry], { externalRecording: true });
  const withAll = measure([entry, experienceEntry, recordingEntry]);
  sizes['@bugcapsule/web/experience'] = { gzip: withEa.gzip - core.gzip, minified: withEa.minified - core.minified };
  sizes['@bugcapsule/web/experience-recording'] = { gzip: withAll.gzip - withEa.gzip, minified: withAll.minified - withEa.minified };
}
const entries = { '@bugcapsule/web': 'packages/web/dist/index.js', '@bugcapsule/web/experience': 'packages/web/dist/experience/index.js', '@bugcapsule/web/experience-recording': 'packages/web/dist/experience-recording/index.js' };

if (process.argv.includes('--update')) {
  let prior = {};
  try {
    prior = JSON.parse(readFileSync(budgetFile, 'utf8'));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const next = {};
  for (const [name, s] of Object.entries(sizes)) {
    // The core budget is only raised by --update when it would be exceeded (it is a ceiling, not a target).
    const keep = name === '@bugcapsule/web' && prior[name] && prior[name].gzipBytes >= s.gzip ? prior[name].gzipBytes : Math.ceil(s.gzip * 1.1);
    next[name] = { entry: entries[name], gzipBytes: keep, measuredGzipBytes: s.gzip, ...(name === '@bugcapsule/web' ? {} : { measuredAs: 'added to an app that already ships @bugcapsule/web' }) };
  }
  writeFileSync(budgetFile, `${JSON.stringify(next, null, 2)}\n`);
  for (const [name, b] of Object.entries(next)) console.log(`bundle size: ${name} budget ${kib(b.gzipBytes)} gzip (measured ${kib(b.measuredGzipBytes)})`);
  process.exit(0);
}

const budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
let failed = false;
for (const [name, s] of Object.entries(sizes)) {
  const budget = budgets[name]?.gzipBytes;
  const added = name === '@bugcapsule/web' ? '' : ' added';
  const line = `${name}: ${kib(s.gzip)} gzip${added} (${kib(s.minified)} minified), budget ${budget === undefined ? 'none' : kib(budget)}`;
  if (budget === undefined) {
    console.error(`bundle size: no budget for ${name}; run with --update. ${line}`);
    failed = true;
  } else if (s.gzip > budget) {
    console.error(`bundle size: over budget by ${kib(s.gzip - budget)}. ${line}`);
    failed = true;
  } else {
    console.log(`bundle size ok. ${line} [${s.gzip} B]`);
  }
}
if (failed) process.exit(1);
