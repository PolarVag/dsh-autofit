// Installs this checkout into the profile that is running right now, so the
// sidebar entry appears after a DSH restart. Same code path the panel/tool use.
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import { guessProfileDir } from '../lib/config.js';
import { installBundle } from '../lib/engine/install.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const profileDir = process.env.DSH_PROFILE_DIR || guessProfileDir();
const result = await installBundle({ pkgDir: root, profileDir });
console.log(JSON.stringify({ profileDir, ...result }, null, 2));
process.exit(result.ok ? 0 : 1);
