'use strict';

const { spawn } = require('child_process');

const apiPort = process.env.PORT || '3030';
const vitePort = process.env.VITE_PORT || '5173';
const env = {
  ...process.env,
  NODE_ENV: process.env.NODE_ENV || 'development',
  HOST: process.env.HOST || '0.0.0.0',
  PORT: apiPort,
  VITE_PORT: vitePort,
  VITE_API_TARGET: process.env.VITE_API_TARGET || `http://127.0.0.1:${apiPort}`,
};

function run(name, command, args) {
  const child = spawn(command, args, { stdio: 'inherit', shell: process.platform === 'win32', env });
  child.on('exit', code => {
    if (shuttingDown) return;
    console.error(`\n${name} s'est arrêté avec le code ${code}. Arrêt du dev server.`);
    shutdown(code || 1);
  });
  return child;
}

let shuttingDown = false;
const api = run('api', process.execPath, ['server.js']);
const viteBin = process.platform === 'win32' ? 'vite.cmd' : 'vite';
const vite = run('vite', viteBin, ['--host', '0.0.0.0', '--port', vitePort]);

function shutdown(code = 0) {
  shuttingDown = true;
  for (const child of [api, vite]) {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  setTimeout(() => process.exit(code), 250).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log(`\nDev Vite: http://localhost:${vitePort}`);
console.log(`API Node:  http://localhost:${apiPort}\n`);
