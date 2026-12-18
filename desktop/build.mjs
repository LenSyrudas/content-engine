import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const target = process.argv[2] || 'all';
const targets = target === 'all' ? ['portable', 'nsis'] : [target];
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const output = path.join(root, 'release', `build-${version}-${process.pid}`);
const localNode = path.join(root, '.tools', 'node-v22.20.0-win-x64', 'node.exe');
const node = process.versions.electron && existsSync(localNode) ? localNode : process.execPath;
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const builderArguments = [
  path.join(root, 'node_modules', 'electron-builder', 'cli.js'),
  '--win', ...targets, `-c.directories.output=${output}`, `-c.electronDist=${electronDist}`,
];
if (process.env.CONTENT_ENGINE_UPDATE_URL) {
  builderArguments.push('-c.publish.provider=generic', `-c.publish.url=${process.env.CONTENT_ENGINE_UPDATE_URL}`);
}
const child = spawn(node, builderArguments, {
  cwd: root,
  env,
  stdio: 'inherit',
  windowsHide: false,
});
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  if (code === 0) {
    try {
      mkdirSync(path.join(root, 'release'), { recursive: true });
      const artifacts = [];
      if (targets.includes('portable')) artifacts.push(`ContentEngine-${version}.exe`);
      if (targets.includes('nsis')) artifacts.push(`ContentEngine-Setup-${version}.exe`);
      for (const artifact of artifacts) {
        copyFileSync(path.join(output, artifact), path.join(root, 'release', artifact));
        console.log(`Desktop artifact copied to release\\${artifact}`);
      }
      console.log(process.env.CSC_LINK || process.env.WIN_CSC_LINK ? 'Certificate configuration was supplied to electron-builder.' : 'No signing certificate supplied; this is an unsigned test build.');
      console.log(process.env.CONTENT_ENGINE_UPDATE_URL ? 'Generic update metadata was enabled.' : 'No update server supplied; automatic update checks are disabled.');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
  }
  process.exitCode = code ?? 0;
});
