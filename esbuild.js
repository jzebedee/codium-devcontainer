const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** The dev container CLI and ripgrep run as they are, beside the bundle. */
function copyTools() {
  fs.rmSync('dist', { recursive: true, force: true });
  const cli = path.dirname(require.resolve('@devcontainers/cli/package.json'));
  for (const entry of ['dist', 'scripts', 'package.json', 'LICENSE.txt', 'ThirdPartyNotices.txt']) {
    fs.cpSync(path.join(cli, entry), path.join('dist', 'devcontainers-cli', entry), { recursive: true });
  }
  const ripgrep = path.join(__dirname, 'node_modules', '@vscode', 'ripgrep-universal');
  for (const arch of ['linux-x64', 'linux-arm64']) {
    fs.cpSync(path.join(ripgrep, 'bin', arch, 'rg'), path.join('dist', 'ripgrep', arch, 'rg'));
  }
  fs.cpSync(path.join(ripgrep, 'LICENSE'), path.join('dist', 'ripgrep', 'LICENSE'));
}

async function main() {
  copyTools();
  const ctx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'node',
    target: 'node22',
    outfile: 'dist/extension.js',
    external: ['vscode'],
    logLevel: 'info',
  });

  if (watch) {
    await ctx.watch();
  } else {
    await ctx.rebuild();
    await ctx.dispose();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
