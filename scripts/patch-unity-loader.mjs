#!/usr/bin/env node
// Patches a Unity Web loader so it runs under Devvit's webview CSP, which
// blocks `blob:` scripts and workers. Unity's loader uses blob: URLs twice:
//
// 1. Framework: it fetches build.framework.js and injects it as a blob: script.
//    Fix: load the (uncompressed) framework from its real URL instead.
// 2. Decompression Fallback: it unpacks gzip/brotli .unityweb files in a Worker
//    created from a blob: URL. Fix: run the same decompress() on the main thread.
//
// Minified variable names change between builds, so both patches match shapes,
// not exact strings.
//
// Usage: node scripts/patch-unity-loader.mjs [path/to/build.loader.js]
// Safe to run repeatedly.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ID = '[A-Za-z_$][\\w$]*';

// URL.createObjectURL(new Blob([e],{type:"application/javascript"}))
const FRAMEWORK_BLOB = new RegExp(
  `URL\\.createObjectURL\\(new Blob\\(\\[${ID}\\],\\{type:"application\\/javascript"\\}\\)\\)`
);

// (n=g[r]).worker||(<create blob worker>),i=n.worker.nextCallbackId++,
// n.worker.callbacks[i]=e,void n.worker.postMessage({id:i,compressed:a},[a.buffer])
const DECOMPRESS_WORKER = new RegExp(
  `\\((${ID})=(${ID})\\[(${ID})\\]\\)\\.worker\\|\\|\\(.*?\\),` +
    `(${ID})=\\1\\.worker\\.nextCallbackId\\+\\+,` +
    `\\1\\.worker\\.callbacks\\[\\4\\]=(${ID}),` +
    `void \\1\\.worker\\.postMessage\\(\\{id:\\4,compressed:(${ID})\\},\\[\\6\\.buffer\\]\\)`,
  's'
);

/** Returns the patched loader source and a log of what changed. */
export const patchLoader = (src) => {
  const log = [];
  let out = src;

  if (FRAMEWORK_BLOB.test(out)) {
    const configVar = new RegExp(`(${ID})\\.frameworkUrl\\.endsWith\\(`).exec(out)?.[1];
    if (!configVar) {
      throw new Error("couldn't find the loader's config variable; the Unity loader format may have changed.");
    }
    out = out.replace(FRAMEWORK_BLOB, `${configVar}.frameworkUrl`);
    log.push(`framework loads from ${configVar}.frameworkUrl instead of a blob: URL`);
  }

  if (DECOMPRESS_WORKER.test(out)) {
    out = out.replace(
      DECOMPRESS_WORKER,
      (_m, dec, table, key, _id, resolve, data) =>
        `(${dec}=${table}[${key}],void ${resolve}(${dec}.decompress(${data})))`
    );
    log.push('.unityweb files decompress on the main thread instead of a blob: Worker');
  }

  if (/new Worker\(/.test(out) || FRAMEWORK_BLOB.test(out)) {
    throw new Error('blob: script or Worker still present after patching; the Unity loader format may have changed.');
  }

  return { src: out, log };
};

const main = () => {
  const path = process.argv[2] ?? 'public/game/Build/build.loader.js';
  const { src, log } = patchLoader(readFileSync(path, 'utf8'));
  writeFileSync(path, src);
  console.log(log.length ? `${path}:\n  - ${log.join('\n  - ')}` : `${path}: already patched.`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
