// Builds dist/spblocker-<version>.zip (manifest at the root) for the Chrome Web Store.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { version } = require(path.join(root, 'extension/manifest.json'));
const out = path.join(root, 'dist', `spblocker-${version}.zip`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(out, { force: true });
execFileSync('zip', ['-r', '-X', '-q', out, '.', '-x', '.*', '*/.*'], { cwd: path.join(root, 'extension') });
console.log(path.relative(root, out));
