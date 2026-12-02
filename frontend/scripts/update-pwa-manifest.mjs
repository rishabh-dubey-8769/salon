import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const configuredOrigin = process.env.VITE_SITE_ORIGIN || 'https://booksalon.onrender.com';
const siteUrl = new URL(configuredOrigin);
if (!['https:', 'http:'].includes(siteUrl.protocol)) {
  throw new Error('VITE_SITE_ORIGIN must use HTTP or HTTPS.');
}

const manifestPath = fileURLToPath(new URL('../dist/manifest.webmanifest', import.meta.url));
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const selfReference = manifest.related_applications?.find((app) => app.platform === 'webapp');
if (!selfReference) {
  throw new Error('The PWA manifest is missing its self-reference in related_applications.');
}

selfReference.id = new URL('/', siteUrl.origin).href;
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
