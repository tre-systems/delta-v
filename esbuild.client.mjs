import { watch } from 'node:fs';
import { build, context } from 'esbuild';
import { copyStaticToDist } from './scripts/bundle-style-css.mjs';

const isWatch = process.argv.includes('--watch');

const sharedConfig = {
  entryPoints: {
    client: 'src/client/main.ts',
    matches: 'src/client/matches-page.ts',
    leaderboard: 'src/client/leaderboard-page.ts',
  },
  bundle: true,
  outdir: 'dist',
  format: 'esm',
  sourcemap: true,
  target: 'es2022',
};

if (isWatch) {
  const refresh = () => {
    const hash = copyStaticToDist();
    console.log(
      `[watch] dist/ refreshed (cache: delta-v-${hash}) at ${new Date().toLocaleTimeString()}`,
    );
  };

  const ctx = await context({
    ...sharedConfig,
    plugins: [
      {
        name: 'copy-static',
        setup(b) {
          b.onEnd((result) => {
            if (result.errors.length === 0) refresh();
          });
        },
      },
    ],
  });

  await ctx.watch();
  console.log('[watch] watching src/ for changes...');

  watch('static', { recursive: true }, (_event, filename) => {
    if (filename) refresh();
  });
} else {
  await build({ ...sharedConfig, minify: true });
  const hash = copyStaticToDist();
  console.log(`Client build complete (cache: delta-v-${hash})`);
}
