import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The manifest sits one level above dist/cli.js and src/, and two above dist/sdk/.
function readManifest(): { version: string } {
  for (const path of ['../package.json', '../../package.json']) {
    try {
      const manifest = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as { name?: string; version: string };
      if (manifest.name === '@imge/cli') return manifest;
    } catch { /* Try the next location. */ }
  }
  return { version: '0.0.0' };
}
const manifest = readManifest();
export const PRODUCT_NAME = 'imge';
export const VERSION = manifest.version;
export const PLAYER_PORT = Number(process.env.IMGE_PLAYER_PORT || 4747);
export const PLAYER_URL = `http://localhost:${PLAYER_PORT}`;
export const ENV_PREFIX = PRODUCT_NAME.replace(/-/g, '_').toUpperCase();
export const DATA_HOME = process.env[`${ENV_PREFIX}_HOME`] || join(homedir(), `.${PRODUCT_NAME}`, 'mcp');
export const SESSIONS_DIR = join(DATA_HOME, 'sessions');
