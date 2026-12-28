import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const esbuildPath = process.env.ESBUILD_PATH;
const esbuild = await import(esbuildPath ? pathToFileURL(esbuildPath).href : 'esbuild');
const nodePaths = (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean);
await esbuild.build({
  entryPoints: [path.join(here, 'main.jsx')], bundle: true, minify: true, format: 'esm', target: ['chrome110'],
  outfile: path.join(root, 'app', 'board.js'), jsx: 'automatic', nodePaths, legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'info',
});
await esbuild.build({ entryPoints: [path.join(here, 'style.css')], bundle: true, minify: true, outfile: path.join(root, 'app', 'board.css'), logLevel: 'info' });
