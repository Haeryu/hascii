// Serve only the installed web directory.
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { spawn } from 'node:child_process';

const [directory, ...args] = process.argv.slice(2);
const root = await realpath(directory);
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm', '.ttf': 'font/ttf', '.png': 'image/png', '.svg': 'image/svg+xml',
};
const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw Error();
    const host = '127.0.0.1:' + server.address().port;
    if (req.headers.host !== host && req.headers.host !== 'localhost:' + server.address().port) throw Error();
    const name = decodeURIComponent(new URL(req.url, 'http://' + host).pathname);
    const path = await realpath(resolve(root, '.' + (name === '/' ? '/index.html' : name)));
    if (!path.startsWith(root + sep)) throw Error();
    const data = await readFile(path);
    res.writeHead(200, {
      'Content-Type': types[extname(path)] || 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  } catch {
    res.writeHead(404).end('Not found');
  }
});
server.on('error', error => {
  if (error.code === 'EADDRINUSE') server.listen(0, '127.0.0.1');
  else throw error;
});
server.on('listening', () => {
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  console.log('hascii   ' + url + '   (Ctrl+C to stop)');
  if (args.includes('--no-open')) return;
  const command = process.platform === 'win32' ? ['rundll32.exe','url.dll,FileProtocolHandler']
    : [process.platform === 'darwin' ? 'open' : 'xdg-open'];
  const child = spawn(command[0], [...command.slice(1), url], {
    stdio: 'ignore', windowsHide: true, detached: true,
  });
  child.on('error', error => console.error(error.message));
  child.unref();
});
server.listen(4173, '127.0.0.1');
