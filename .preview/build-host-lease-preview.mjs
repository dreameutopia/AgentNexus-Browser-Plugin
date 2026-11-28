// 打包 CLI 执行权限占用浮层预览入口
// （.vue SFC 经 compiler-sfc 编译 + 真实 AppDialog 二次确认链路）
// 产物落在 node_modules/.cache（仓库内缓存目录，天然被 git 忽略），不进版本库
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { parse, compileScript } from '@vue/compiler-sfc';

const root = process.cwd();
const outDir = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(outDir, { recursive: true });

// 样式：取 HostLeaseOverlay SFC <style> 原文单独落盘（预览不打 scopeId——
// 选择器本身唯一；AppDialog 样式由 HTML 直接 link 生产的 app-dialog.css）
const sfcFile = path.join(root, 'entrypoints/sidepanel/components/feedback/HostLeaseOverlay.vue');
const { descriptor } = parse(fs.readFileSync(sfcFile, 'utf8'), { filename: sfcFile });
fs.writeFileSync(
  path.join(outDir, 'host-lease-overlay.css'),
  descriptor.styles.map(style => style.content).join('\n'),
);

await build({
  entryPoints: [path.join(root, '.preview/host-lease-preview.ts')],
  outfile: path.join(outDir, 'host-lease-preview.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  loader: { '.css': 'empty' },
  logLevel: 'info',
  plugins: [
    {
      name: 'vue-sfc',
      setup(api) {
        api.onResolve({ filter: /\.vue$/ }, args => ({ path: path.resolve(args.resolveDir, args.path), namespace: 'vue-sfc' }));
        api.onLoad({ filter: /.*/, namespace: 'vue-sfc' }, args => {
          const { descriptor: desc } = parse(fs.readFileSync(args.path, 'utf8'), { filename: args.path });
          const script = compileScript(desc, { id: 'host-lease-preview', inlineTemplate: true });
          return { contents: script.content, loader: 'ts', resolveDir: path.dirname(args.path) };
        });
      },
    },
    {
      name: 'alias-at',
      setup(api) {
        api.onResolve({ filter: /^@\// }, args => {
          const base = path.join(root, args.path.slice(2));
          for (const candidate of [base, `${base}.ts`, `${base}.vue`, path.join(base, 'index.ts')]) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return { path: candidate };
          }
          return { path: base };
        });
      },
    },
  ],
});
