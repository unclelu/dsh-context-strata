import { rmSync } from 'node:fs';
import { basename, resolve } from 'node:path';

// tsc does not remove stale outputs: files moved/renamed in src would otherwise
// linger in dist and ship in the package as ghost artifacts. Wipe dist before
// every build so the output is exactly the current sources.
const dist = resolve('dist');
if (basename(dist) !== 'dist') throw new Error(`refusing to clean unexpected path: ${dist}`);
rmSync(dist, { recursive: true, force: true });
