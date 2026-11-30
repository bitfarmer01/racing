// Bundles the renderer (src/index.js with three.js, postprocessing and
// N8AO) into one minified ES module, gfx.bundle.js, that loader.js imports.
// Run `npm ci && npm run build` in web/gfx after changing src/.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.js'],
  bundle: true,
  format: 'esm',
  minify: true,
  sourcemap: false,
  target: ['chrome110', 'firefox115', 'safari16'],
  outfile: 'gfx.bundle.js',
  legalComments: 'eof',
  logLevel: 'info',
});
