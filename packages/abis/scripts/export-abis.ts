import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_ROOT, generate } from './generate.ts';

const files = generate();
const dir = join(PACKAGE_ROOT, 'src');
mkdirSync(dir, { recursive: true });
for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, { encoding: 'utf8' });
console.log(`wrote ${Object.keys(files).length} ABI modules to src/`);
