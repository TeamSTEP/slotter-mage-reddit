#!/usr/bin/env node
// Imports a Unity Web build into public/game, ready for Devvit.
//
// Expects a build made with Compression Format = Gzip (or Brotli) and
// Decompression Fallback = on, built into a folder named `build` so the files
// are build.*. All four Build files come from the same build: the framework is
// generated glue for that exact wasm, so they must always be replaced together.
//
// Steps: copy data/wasm as-is, decompress the framework to plain .js, patch the
// loader for Devvit's CSP, copy StreamingAssets.
//
// Usage: node scripts/unity-import.mjs [unity-build-dir]
//        (default: ~/Projects/SlotterMage/build)

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { patchLoader } from './patch-unity-loader.mjs';

const fail = (msg) => {
  console.error(`unity-import: ${msg}`);
  process.exit(1);
};
// TODO: change the project path to be parsed as an argument so this can work in CI/CD
const srcDir = resolve(process.argv[2] ?? join(homedir(), 'Projects/SlotterMage/build'));
const srcBuild = join(srcDir, 'Build');
const outDir = resolve('public/game');
const outBuild = join(outDir, 'Build');

const need = (name) => {
  const p = join(srcBuild, name);
  if (!existsSync(p)) {
    const plain = name.replace(/\.unityweb$/, '');
    if (name !== plain && existsSync(join(srcBuild, plain))) {
      fail(
        `found ${plain} but not ${name}: this build is uncompressed. ` +
          'Build with Compression Format = Gzip and Decompression Fallback = on.'
      );
    }
    fail(`missing ${p}. Did you build into a folder named "build"?`);
  }
  return p;
};

const loader = need('build.loader.js');
const framework = need('build.framework.js.unityweb');
const data = need('build.data.unityweb');
const wasm = need('build.wasm.unityweb');

// Guard against importing a half-written or mixed build.
// const times = [loader, framework, data, wasm].map((p) => statSync(p).mtimeMs);
// if (Math.max(...times) - Math.min(...times) > 5 * 60_000) {
//   fail(`files in ${srcBuild} are from different builds (mtimes differ by >5 min). Rebuild in Unity.`);
// }

const decompress = (buf) => (buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : brotliDecompressSync(buf));

// Validate the reward catalog exported with this build (SlotterMage >
// Export Reward Catalog) against the server's copy before touching public/game.
// Aliases/retired entries live in the server copy and must be preserved.
const catalogPath = join(srcDir, 'reward-catalog.json');
if (existsSync(catalogPath)) {
  const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  const exported = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const serverCatalog = JSON.parse(readFileSync(resolve('src/server/core/reward-catalog.json'), 'utf8'));
  const exportedIds = (exported.ids ?? []).map(norm);
  if (new Set(exportedIds).size !== exportedIds.length) fail('reward-catalog.json has duplicate ids');
  const serverIds = new Set((serverCatalog.ids ?? []).map(norm));
  const missing = exportedIds.filter((id) => !serverIds.has(id));
  if (missing.length > 0) {
    fail(
      `reward catalog drift: build exports [${missing.join(', ')}] missing from src/server/core/reward-catalog.json. ` +
        'Add them (or declare aliases/retired) and bump the catalog version in both repos.'
    );
  }
  if (String(exported.version) !== String(serverCatalog.version)) {
    fail(`reward catalog version mismatch: build=${exported.version} server=${serverCatalog.version}`);
  }
  console.log(`Reward catalog v${exported.version} validated (${exportedIds.length} ids)`);
} else {
  console.warn('unity-import: no reward-catalog.json in build dir; skipping catalog validation (run SlotterMage > Export Reward Catalog)');
}

// Patch first so a loader-format change aborts before public/game is touched.
const { src: patchedLoader, log } = patchLoader(readFileSync(loader, 'utf8'));
const frameworkJs = decompress(readFileSync(framework));

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outBuild, { recursive: true });
writeFileSync(join(outBuild, 'build.loader.js'), patchedLoader);
writeFileSync(join(outBuild, 'build.framework.js'), frameworkJs);
cpSync(data, join(outBuild, 'build.data.unityweb'));
cpSync(wasm, join(outBuild, 'build.wasm.unityweb'));
if (existsSync(join(srcDir, 'StreamingAssets'))) {
  cpSync(join(srcDir, 'StreamingAssets'), join(outDir, 'StreamingAssets'), { recursive: true });
}

console.log(`Imported ${srcDir} -> public/game`);
for (const line of log) console.log(`  - ${line}`);
