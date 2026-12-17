'use strict';

// The standalone file:// renderer ships the same sources as Express. Do not
// load scripts from a connected instance or add theme access to the preload.
const fs = require('node:fs');
const path = require('node:path');
const source = path.resolve(__dirname, '../../public');
const target = path.resolve(__dirname, '../src/renderer/theme-assets');
const files = [
  'js/liquid-boot.js', 'js/theme-runtime.js', 'js/liquid-optics.js', 'js/liquid-switch.js', 'js/liquid-glass.js',
  'css/liquid-glass.css', 'css/liquid-material.css',
];
for (const relative of files) {
  const out = path.join(target, relative);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.copyFileSync(path.join(source, relative), out);
}
fs.cpSync(path.join(source, 'assets/wallpapers'), path.join(target, 'wallpapers'), { recursive: true });
fs.copyFileSync(path.join(source, 'assets/theme-notices.txt'), path.join(target, 'theme-notices.txt'));
console.log(`Prepared CrewRouter theme assets in ${path.relative(process.cwd(), target)}`);
