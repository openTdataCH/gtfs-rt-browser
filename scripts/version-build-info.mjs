import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const outputDirectory = resolve(process.argv[2] ?? 'dist/gtfs-rt-viz/browser');
const indexPath = join(outputDirectory, 'index.html');
const metadata = readFileSync(join(outputDirectory, 'build-info.js'), 'utf8');
const version = createHash('sha256').update(metadata).digest('hex').slice(0, 16);
const html = readFileSync(indexPath, 'utf8');
const scriptReference = /src="build-info\.js(?:\?[^"]*)?"/;

if (!scriptReference.test(html)) throw new Error('Build metadata script missing from generated index.html');

const appHtml = html.replace(scriptReference, `src="build-info.js?v=${version}"`);
writeFileSync(indexPath, appHtml, 'utf8');

// Serve direct visits to view routes on static hosts.
for (const view of ['agency', 'timeline', 'map']) {
  const viewDirectory = join(outputDirectory, view);
  mkdirSync(viewDirectory, { recursive: true });
  writeFileSync(join(viewDirectory, 'index.html'), appHtml, 'utf8');
}
