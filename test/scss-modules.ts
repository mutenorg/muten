// scss-modules: a component's own `.module.scss`, imported from code, gives its class map and puts its compiled
// stylesheet on the page once. Two modules that both name a class `.card` must never collide, nesting and `@use`
// must compile (sass), and the partial a module uses must be watched so an edit to it rebuilds.
//   node --experimental-strip-types test/scss-modules.ts      (after npm run build)
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { registerScssModules } from '../dist/scss-modules.js';

const ROOT = join(import.meta.dirname, '..');   // the engine's own folder: its sass resolves from here
const DIR = join(ROOT, '.tmp-scss-modules');
const RUNTIME = 'virtual:test/runtime';

rmSync(DIR, { recursive: true, force: true });
mkdirSync(join(DIR, 'billing'), { recursive: true });
mkdirSync(join(DIR, 'services'), { recursive: true });
writeFileSync(join(DIR, '_tokens.scss'), '$ink: #f4f4f2;\n');
writeFileSync(join(DIR, 'billing', 'Card.module.scss'), "@use '../tokens' as t;\n.card { color: t.$ink; &:hover { opacity: 0.8; } }\n");
writeFileSync(join(DIR, 'services', 'Card.module.scss'), '.card { padding: 4px; }\n');
writeFileSync(join(DIR, 'entry.js'), [
  "import billing from './billing/Card.module.scss';",
  "import services from './services/Card.module.scss';",
  `import { sheets } from '${RUNTIME}';`,
  'export { billing, services, sheets };',
].join('\n'));

type Built = { billing: { card: string }; services: { card: string }; sheets: string[] };
async function buildEntry(minify: boolean): Promise<Built> {
  const result = await esbuild.build({
    entryPoints: [join(DIR, 'entry.js')], bundle: true, write: false, format: 'esm', outdir: join(DIR, 'out'), minify,
    plugins: [
      { name: 'test-runtime', setup(build) {
        build.onResolve({ filter: /^virtual:test\// }, (args) => ({ path: args.path, namespace: 'test' }));
        build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export const sheets = []; export function injectCss(css) { sheets.push(css); }', loader: 'js' }));
      } },
      { name: 'scss-modules', setup(build) {
        registerScssModules(build, ROOT, RUNTIME);
      } },
    ],
  });
  const js = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? '';
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}

try {
  const built = await buildEntry(false);

  // each module's class has a name of its own, made from its place
  assert.notEqual(built.billing.card, built.services.card, 'two modules naming `.card` must not collide');
  assert.match(built.billing.card, /billing_Card_card/);
  assert.match(built.services.card, /services_Card_card/);

  // each stylesheet reaches the page once, compiled: the token from the partial, the nested hover
  assert.equal(built.sheets.length, 2);
  const billingSheet = built.sheets.find((sheet) => sheet.includes(built.billing.card)) ?? '';
  assert.match(billingSheet, /#f4f4f2/);
  assert.match(billingSheet, new RegExp(`\\.${built.billing.card}:hover`));
  console.log('✓ two modules with the same class name get names of their own');
  console.log('✓ sass compiles them (a partial through @use, nesting) and each sheet reaches the page once');

  // a build minifies, and each module is compiled alone: its class names must still be its own, never the short `a`
  // the next module would be handed too (21 Nov: every React screen of a bundled panel lost its layout that way)
  const minified = await buildEntry(true);
  assert.notEqual(minified.billing.card, minified.services.card, 'minified, two modules naming `.card` must not collide');
  assert.match(minified.billing.card, /billing_Card_card/);
  assert.ok(minified.sheets.every((sheet) => !sheet.trim().includes('\n')), 'the sheet itself is minified');
  console.log('✓ a minified build keeps each module\'s class names its own');

  // the partial is watched: the module's load names _tokens.scss, so an edit to it rebuilds the module that uses it
  type Load = (args: { path: string }) => Promise<{ watchFiles?: string[]; contents?: string }>;
  const loads: Load[] = [];
  registerScssModules({ initialOptions: {}, onLoad: (_options: object, load: Load) => { loads.push(load); } }, ROOT, RUNTIME);
  const loaded = await loads[0]?.({ path: join(DIR, 'billing', 'Card.module.scss') });
  assert.ok(loaded?.watchFiles?.some((file) => file.endsWith('_tokens.scss')), 'the partial a module uses is watched');
  console.log('✓ the partials a module uses are watched (an edit to one rebuilds it)');

  // `muten dev` asks for every module on each save: one whose files did not change is given back as it was, and an edit
  // to the module or to a partial it uses builds it again
  const card = join(DIR, 'billing', 'Card.module.scss');
  const again = await loads[0]?.({ path: card });
  assert.equal(again, loaded, 'nothing changed: the same result, not built again');
  writeFileSync(join(DIR, '_tokens.scss'), '$ink: #0b0c0d;\n');
  const recolored = await loads[0]?.({ path: card });
  assert.match(recolored?.contents ?? '', /#0b0c0d/, 'an edit to the partial is built');
  writeFileSync(card, "@use '../tokens' as t;\n.card { color: t.$ink; margin: 7px; }\n");
  const edited = await loads[0]?.({ path: card });
  assert.match(edited?.contents ?? '', /margin: 7px/, 'an edit to the module is built');
  rmSync(join(DIR, '_tokens.scss'));
  const broken: { errors?: object[] } | undefined = await loads[0]?.({ path: card });
  assert.equal(broken?.errors?.length, 1, 'a partial that is gone is an error, never the last good result');
  console.log('✓ a module is built again only when its files changed');
} finally {
  rmSync(DIR, { recursive: true, force: true });
}
