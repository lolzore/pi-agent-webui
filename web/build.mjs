/*
 * Small esbuild-based production/test bundler.
 *
 * The runtime is already TypeScript ESM. Vite was only being used to bundle it,
 * minify CSS and rewrite the one HTML entry; using esbuild directly keeps the
 * build to one small tool and leaves the emitted page exactly the same shape the
 * bridge already serves.
 */
import esbuild from 'esbuild';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TEST = process.argv.includes('--test');
const OUT = path.join(ROOT, TEST ? 'dist-test' : 'dist');
const SOURCEMAPS = process.env.PI_BUILD_SOURCEMAPS === '1';
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);

const alias = {
  name: 'web-alias',
  setup(build) {
    build.onResolve({ filter: /^@\// }, (args) => ({
      path: path.join(ROOT, 'src', args.path.slice(2) + '.ts'),
    }));
  },
};

await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });

const entry = path.join(ROOT, 'src', TEST ? 'test-main.ts' : 'main.ts');
const result = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2020',
  minify: true,
  // The page is served as UTF-8; emitting the literal characters is smaller
  // than escaping every emoji and accented string as \uXXXX.
  charset: 'utf8',
  sourcemap: SOURCEMAPS ? 'external' : false,
  outfile: path.join(OUT, 'app.js'),
  plugins: [alias],
});
const jsFile = result.outputFiles.find((f) => f.path.endsWith('.js'));
const js = jsFile.text;
const jsHash = hash(js);
const jsName = `app-${jsHash}.js`;
await fs.writeFile(path.join(OUT, jsName), js);
if (SOURCEMAPS) {
  const mapFile = result.outputFiles.find((f) => f.path.endsWith('.js.map'));
  if (mapFile) {
    const mapName = `${jsName}.map`;
    await fs.writeFile(path.join(OUT, mapName), mapFile.text.replace('app.js', jsName));
    await fs.writeFile(path.join(OUT, jsName), js.replace(/\/\/# sourceMappingURL=.*$/m, `//# sourceMappingURL=${mapName}`));
  }
}

const cssRaw = await fs.readFile(path.join(ROOT, 'style.css'), 'utf8');
const css = await esbuild.transform(cssRaw, { loader: 'css', minify: true });
const cssHash = hash(css.code);
const cssName = `style-${cssHash}.css`;
await fs.writeFile(path.join(OUT, cssName), css.code);

let html = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
html = html.replace('href="style.css"', `href="./${cssName}"`);
html = html.replace('src="/src/main.ts"', `src="./${jsName}"`);
await fs.writeFile(path.join(OUT, 'index.html'), html);

console.log(`  ${TEST ? 'test' : 'production'} bundle: ${jsName} (${js.length} bytes), ${cssName} (${css.code.length} bytes)`);
