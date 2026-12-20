import {readdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const release = process.argv[2];
if (!/^\d+-\d+$/.test(release)) throw Error('Expected a Pages run ID and attempt.');

const root = 'zig-out/web';
// A module's query string is not inherited by its imports, worker or fetch URLs.
const asset = /(['"`])(\.\/[^'"`\s?#]+\.(?:js|css|wasm|json|png|ttf))(?:\?v=[\d-]+)?\1/g;
const files = await readdir(root, {recursive: true});
await Promise.all(files.filter(file => /\.(html|js)$/.test(file)).map(async file => {
  const path = join(root, file);
  const source = await readFile(path, 'utf8');
  const versioned = source.replace(asset, `$1$2?v=${release}$1`);
  if (versioned !== source) await writeFile(path, versioned);
}));
