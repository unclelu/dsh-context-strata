import { copyFileSync, cpSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const source = resolve('src/store/workers');
const target = resolve('dist/store/workers');
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });
// The Worker imports the one pure stats implementation; tsc does not emit .mjs.
mkdirSync(resolve('dist/core'), { recursive: true });
copyFileSync(resolve('src/core/stats-model.mjs'), resolve('dist/core/stats-model.mjs'));
