'use strict';
// Runs on the Mac build only. Without a paid Apple developer certificate the app
// still has to carry a basic signature or an Apple chip Mac refuses to open it.
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

exports.default = async function (context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK || process.env.CSC_NAME) return;   // a real certificate was used
  if (context.appOutDir.endsWith('-temp')) return;              // half of a two-chip build, the finished app is signed instead
  const app = fs.readdirSync(context.appOutDir).find((n) => n.endsWith('.app'));
  if (!app) return;
  const target = path.join(context.appOutDir, app);
  console.log('  ad-hoc signing', target);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', target], { stdio: 'inherit' });
};
