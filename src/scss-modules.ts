// scss-modules: a `.module.scss` imported from code (a React component's own styles, a Custom's), the way a React app
// writes them: `import styles from './Card.module.scss'` and `className={styles.card}`. Sass (the app's own, as for
// styles.scss) compiles it, esbuild's own CSS modules (`local-css`) give each class a name of its own so two modules
// never collide, and the module exports that class map and puts its stylesheet on the page the first time it is
// imported (the runtime's injectCss, deduped by content), in dev and in a build alike. The app's global stylesheet
// (styles.css / styles.scss) is untouched: this is only for the styles that belong to one component.
//   build.onLoad … registerScssModules(build, root, runtimeId)   (esbuild-muten.ts, once, inside the muten plugin)

import * as esbuild from 'esbuild';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODULE_SCSS = /\.module\.scss$/;
// the name esbuild builds each class from: the file's place in the app, so `ui/Card` and `admin/Card` never meet
const UNSAFE_IN_NAME = /[^A-Za-z0-9_]/g;
const LOCAL_SHEET = 'muten-scss-module';

/** What the app's sass gives back: its CSS and the files it read (to rebuild when a partial changes). */
interface SassResult { css: string; loadedUrls: URL[] }
interface Sass { compile(path: string, options: { loadPaths: string[] }): SassResult }

/** The app's own sass, as styles.scss uses it; a clear error when the app has none. */
async function appSass(root: string): Promise<Sass> {
  const requireFromApp = createRequire(join(root, 'package.json'));
  const loaded = await import(pathToFileURL(requireFromApp.resolve('sass')).href);
  const sass: Sass = loaded.default ?? loaded;
  return sass;
}

/** A name for the module's classes made of its place in the app: src/react/ui/Card.module.scss → src_react_ui_Card. */
function sheetName(root: string, file: string): string {
  return relative(root, file).replace(MODULE_SCSS, '').replace(UNSAFE_IN_NAME, '_');
}

/** The class map and the stylesheet of one compiled module, through esbuild's local-css (its own CSS modules). */
async function localSheet(css: string, name: string, minify: boolean): Promise<{ classMap: string; sheet: string }> {
  const entry = `${name}.module.css`;
  const result = await esbuild.build({
    stdin: { contents: `import classes from ${JSON.stringify(entry)};\nexport default classes;\n`, loader: 'js', resolveDir: '/' },
    // a build minifies the sheet but never the class names: each module is built alone, so short names (a, b, p) would
    // be handed out again by the next module and two components would share one class
    bundle: true, write: false, format: 'esm', outdir: '/', minifyWhitespace: minify, minifySyntax: minify, minifyIdentifiers: false,
    plugins: [{
      name: LOCAL_SHEET,
      setup(build) {
        build.onResolve({ filter: /\.module\.css$/ }, (args) => ({ path: args.path, namespace: LOCAL_SHEET }));
        build.onLoad({ filter: /.*/, namespace: LOCAL_SHEET }, () => ({ contents: css, loader: 'local-css' }));
      },
    }],
  });
  const classMap = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? 'export default {};';
  const sheet = result.outputFiles.find((file) => file.path.endsWith('.css'))?.text ?? '';
  return { classMap, sheet };
}

/** A module as it was last built here, and the files it was made of as they were then. */
interface Built { result: esbuild.OnLoadResult; stamps: Map<string, string> }

/** What tells a file changed: when it was written and its size ('' when it is gone). */
function stampOf(file: string): string {
  try { const { mtimeMs, size } = statSync(file); return `${mtimeMs}:${size}`; } catch { return ''; }
}

const unchanged = (built: Built): boolean => [...built.stamps].every(([file, stamp]) => stamp !== '' && stampOf(file) === stamp);

/** Turns every `.module.scss` the app's code imports into its class map and its stylesheet, put on the page once. */
export function registerScssModules(build: esbuild.PluginBuild, root: string, runtimeId: string): void {
  const minify = build.initialOptions.minify === true;
  // `muten dev` builds again on each save, and an app has hundreds of these: only the ones whose files changed are
  const kept = new Map<string, Built>();
  build.onLoad({ filter: MODULE_SCSS }, async (args) => {
    const before = kept.get(args.path);
    if (before && unchanged(before)) return before.result;
    try {
      const sass = await appSass(root);
      const stamp = stampOf(args.path);   // before it is read: a save meanwhile builds it again
      const compiled = sass.compile(args.path, { loadPaths: [dirname(args.path), join(root, 'src')] });
      const { classMap, sheet } = await localSheet(compiled.css, sheetName(root, args.path), minify);
      const watchFiles = compiled.loadedUrls.filter((url) => url.protocol === 'file:').map((url) => fileURLToPath(url));
      const stamps = new Map(watchFiles.map((file) => [file, stampOf(file)]));
      stamps.set(args.path, stamp);
      const result: esbuild.OnLoadResult = {
        contents: `import { injectCss } from ${JSON.stringify(runtimeId)};\ninjectCss(${JSON.stringify(sheet)});\n${classMap}`,
        loader: 'js',
        resolveDir: dirname(args.path),
        watchFiles,
      };
      kept.set(args.path, { result, stamps });
      return result;
    } catch (error) {
      return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
    }
  });
}
