import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { reasonGuide } from '../src/agents.js';

const file = fileURLToPath(new URL('../docs/agents.md', import.meta.url));
const before = readFileSync(file, 'utf8');
const after = reasonGuide(before);
if (after !== before) writeFileSync(file, after);
process.stdout.write(`${after === before ? 'unchanged' : 'updated'}: ${file}\n`);
