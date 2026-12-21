import { createHash } from 'node:crypto';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/** Matches `@import url('/path?query');` from static/style.css */
const STYLE_IMPORT_RE =
  /@import\s+url\((['"]?)(\/[^'")?]+)(?:\?[^'")]*)?\1\)\s*;/g;

/**
 * Inlines absolute-path CSS imports from `style.css` into one stylesheet.
 * Sources live under `static/`; run after copying static → `dist/`.
 */
export function bundleStyleCss(rootDir) {
  const entryPath = join(rootDir, 'style.css');
  const src = readFileSync(entryPath, 'utf8');
  let out = '';
  let lastIndex = 0;
  for (const match of src.matchAll(new RegExp(STYLE_IMPORT_RE.source, 'g'))) {
    out += src.slice(lastIndex, match.index);
    const urlPath = match[2];
    const filePath = join(rootDir, urlPath.slice(1));
    out += `${readFileSync(filePath, 'utf8')}\n`;
    lastIndex = match.index + match[0].length;
  }
  out += src.slice(lastIndex);
  return `${out.trim()}\n`;
}

/**
 * Writes `dist/style.css` (bundled), injects `__BUILD_HASH__` into SW and CSS,
 * and cache-busts `index.html` asset URLs with a `?v=<hash>` query.
 *
 * The hash query lets us pair an immutable cache header with the assets
 * (see `static/_headers`). New builds get a new query, browsers cache each
 * version forever, and revalidation round-trips disappear for repeat visits.
 */
export function postprocessDistStatic() {
  const clientJs = readFileSync('dist/client.js');
  const matchesJs = readFileSync('dist/matches.js');
  const leaderboardJs = readFileSync('dist/leaderboard.js');
  const swTemplate = readFileSync('dist/sw.js', 'utf8');
  const bundledCss = bundleStyleCss('static');
  const pagesCss = readFileSync('dist/pages.css', 'utf8');
  const hash = createHash('sha256')
    .update(clientJs)
    .update(matchesJs)
    .update(leaderboardJs)
    .update(swTemplate)
    .update(bundledCss)
    .update(pagesCss)
    .digest('hex')
    .slice(0, 8);

  const injectBuildHash = (content) =>
    content.replaceAll('__BUILD_HASH__', hash);

  writeFileSync('dist/sw.js', injectBuildHash(swTemplate));
  writeFileSync('dist/style.css', injectBuildHash(bundledCss));

  const indexHtml = readFileSync('dist/index.html', 'utf8');
  writeFileSync(
    'dist/index.html',
    indexHtml
      .replace('/style.css', `/style.css?v=${hash}`)
      .replace('/client.js', `/client.js?v=${hash}`),
  );

  for (const [file, scriptPath] of [
    ['dist/agents.html', null],
    ['dist/leaderboard.html', '/leaderboard.js'],
    ['dist/matches.html', '/matches.js'],
  ]) {
    let html = readFileSync(file, 'utf8').replace(
      '/pages.css',
      `/pages.css?v=${hash}`,
    );
    if (scriptPath) {
      html = html.replace(scriptPath, `${scriptPath}?v=${hash}`);
    }
    writeFileSync(file, html);
  }

  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  writeFileSync(
    'dist/version.json',
    `${JSON.stringify(
      {
        packageVersion: pkg.version ?? '0.0.0',
        assetsHash: hash,
      },
      null,
      2,
    )}\n`,
  );

  return hash;
}

/** Copy `static/` into `dist/` (excluding unbundled `styles/` & dotfiles) and run bundle + hash injection. */
export function copyStaticToDist() {
  rmSync('dist/styles', { recursive: true, force: true });
  cpSync('static', 'dist', {
    recursive: true,
    filter: (src) => {
      const name = basename(src);
      if (name === '.DS_Store') return false;
      if (src === 'static/styles' || src.startsWith('static/styles/')) {
        return false;
      }
      return true;
    },
  });
  return postprocessDistStatic();
}
