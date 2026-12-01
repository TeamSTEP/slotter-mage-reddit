#!/usr/bin/env node
// Patches a Unity Web loader so it runs under Devvit's webview CSP.
//
// With "Decompression Fallback" enabled, Unity's loader fetches the framework
// file and injects it as a `blob:` script. Devvit's CSP
// (`script-src 'self' https://webview.devvit.net ... 'wasm-unsafe-eval'`)
// blocks blob: scripts, so the game never starts. Reddit's official Unity
// template ships the same fix: load the (uncompressed) framework from its real
// URL instead of a blob URL.
//
// Usage: node scripts/patch-unity-loader.mjs [path/to/build.loader.js]
// Safe to run repeatedly.

import { readFileSync, writeFileSync } from 'node:fs';

const path = process.argv[2] ?? 'public/game/Build/build.loader.js';
const src = readFileSync(path, 'utf8');

const BLOB =
  /URL\.createObjectURL\(new Blob\(\[e\],\{type:"application\/javascript"\}\)\)/;

if (!BLOB.test(src)) {
  console.log(`${path}: already patched (or no blob framework loader found).`);
  process.exit(0);
}

// The loader's minified config variable, e.g. `b` in `b.frameworkUrl.endsWith(`.
const configVar = /([A-Za-z_$][\w$]*)\.frameworkUrl\.endsWith\(/.exec(src)?.[1];
if (!configVar) {
  console.error(
    `${path}: could not find the loader's config variable; the Unity loader format may have changed.`
  );
  process.exit(1);
}

writeFileSync(path, src.replace(BLOB, `${configVar}.frameworkUrl`));
console.log(`${path}: framework now loads from ${configVar}.frameworkUrl instead of a blob: URL.`);
