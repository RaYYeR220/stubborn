// Writes the credential schemas and CIS-4 metadata served from apps/web/public/schemas.
// Usage: pnpm --filter @stubborn/chain schemas   (PUBLIC_BASE_URL overrides the default origin)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PUBLIC_BASE_URL, publicSchemaFiles } from '../src/credentials.ts';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../apps/web/public/schemas');
fs.mkdirSync(dir, { recursive: true });
for (const [name, content] of Object.entries(publicSchemaFiles())) {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(content, null, 2) + '\n');
    console.log(`wrote ${name} -> ${PUBLIC_BASE_URL}/schemas/${name}`);
}
