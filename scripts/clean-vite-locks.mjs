#!/usr/bin/env node
import { readdirSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const projectRoot = process.cwd();
const lockDir = join(projectRoot, 'node_modules', '.vite', 'lock');

let cleaned = 0;

if (existsSync(lockDir)) {
  try {
    const files = readdirSync(lockDir);
    for (const file of files) {
      if (file.endsWith('.json')) {
        const filePath = join(lockDir, file);
        try {
          unlinkSync(filePath);
          cleaned++;
        } catch (err) {
          // File might be in use, skip
        }
      }
    }
  } catch (err) {
    // Directory might not exist or be inaccessible
  }
}

if (cleaned > 0) {
  console.log(`Cleaned ${cleaned} stale Vite lock file(s)`);
}