import { spawn } from 'node:child_process';
import { mkdir, copyFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'native/wifi-info/main.swift');
const plist = join(root, 'native/wifi-info/Info.plist');
const bundle = join(root, 'dist/native/Internet Quality Monitor Wi-Fi.app');
const executable = join(bundle, 'Contents/MacOS/WifiInfo');
const mode = process.argv[2];

async function run(command, args) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`)));
  });
}

try {
  if (process.platform !== 'darwin') throw new Error('The optional Wi-Fi helper requires macOS.');
  if (!['build', 'setup'].includes(mode)) throw new Error('Use build or setup.');
  const inputs = await Promise.all([stat(source), stat(plist), stat(fileURLToPath(import.meta.url))]);
  const built = await stat(executable).catch(() => null);
  const signed = await stat(join(bundle, 'Contents/_CodeSignature/CodeResources')).catch(() => null);
  if (!built || !signed || inputs.some(input => input.mtimeMs > built.mtimeMs)) {
    await mkdir(join(bundle, 'Contents/MacOS'), { recursive: true });
    const moduleCache = join(root, 'dist/native/module-cache');
    await mkdir(moduleCache, { recursive: true });
    console.log('Building the optional Wi-Fi helper with Apple’s Command Line Tools…');
    await run('/usr/bin/xcrun', ['swiftc', '-O', '-module-cache-path', moduleCache, source, '-o', executable]);
    await copyFile(plist, join(bundle, 'Contents/Info.plist'));
    await run('/usr/bin/codesign', ['--force', '--sign', '-', bundle]);
  }
  console.log(`Wi-Fi helper ready: ${bundle}`);
  if (mode === 'setup') {
    console.log('Please review the macOS Location Services prompt for “Internet Quality Monitor Wi-Fi”. This permission allows reading the current Wi-Fi name; the helper does not read geographic coordinates.');
    await run('/usr/bin/open', ['-n', '-W', bundle, '--args', '--authorize']);
    console.log('Now refresh the network information in the web app, or run npm run doctor. If permission was denied, use System Settings → Privacy & Security → Location Services → Internet Quality Monitor Wi-Fi.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error('For compilation, Apple’s Command Line Tools are required (xcode-select --install). The monitor still works without this optional helper.');
  process.exitCode = 1;
}
