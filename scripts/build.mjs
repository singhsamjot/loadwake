import { build, context } from 'esbuild';
import { chmodSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const serve = process.argv.includes('--serve');
const watch = process.argv.includes('--watch') || serve;

const shared = { bundle: true, sourcemap: watch, logLevel: 'info', target: 'es2022' };

const cli = {
  ...shared,
  entryPoints: ['src/cli/index.ts'],
  outfile: 'dist/cli.js',
  platform: 'node',
  format: 'esm',
  // yaml ships both builds; the Node entry keeps the CLI dependency external.
  // The shebang comes from src/cli/index.ts, so no banner is added here.
  external: ['yaml'],
};

const lib = {
  ...shared,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  platform: 'neutral',
  format: 'esm',
  mainFields: ['module', 'main'],
};

const web = {
  ...shared,
  entryPoints: ['web/src/main.tsx'],
  outfile: 'web/dist/app.js',
  platform: 'browser',
  format: 'esm',
  jsx: 'automatic',
  minify: !watch,
  define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' },
  loader: { '.yaml': 'text' },
};

const worker = { ...web, entryPoints: ['web/src/worker.ts'], outfile: 'web/dist/worker.js' };

function copyStatic() {
  mkdirSync('web/dist', { recursive: true });
  cpSync('web/index.html', 'web/dist/index.html');
  cpSync('web/styles.css', 'web/dist/styles.css');
  cpSync('web/logo.svg', 'web/dist/logo.svg');
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml' };

async function startServer(port) {
  const server = createServer(async (req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    const rel = normalize(url === '/' ? '/index.html' : url).replace(/^(\.\.[/\\])+/, '');
    try {
      const body = await readFile(join('web/dist', rel));
      res.writeHead(200, { 'content-type': MIME[extname(rel)] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  server.listen(port, '127.0.0.1', () => console.log(`demo on http://127.0.0.1:${port}`));
}

if (watch) {
  for (const cfg of [cli, lib, web, worker]) {
    const ctx = await context(cfg);
    await ctx.watch();
  }
  copyStatic();
  chmodSync('dist/cli.js', 0o755);
  if (serve) await startServer(Number(process.env.PORT ?? 5173));
} else {
  rmSync('dist', { recursive: true, force: true });
  rmSync('web/dist', { recursive: true, force: true });
  await build(cli);
  await build(worker);
  await build(lib);
  await build(web);
  copyStatic();
  chmodSync('dist/cli.js', 0o755);
}
