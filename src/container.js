import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [command, ...args] = process.argv.slice(2);
const workerEnv = { ...process.env };
delete workerEnv.CONTROL_PLANE_API_KEY;
const children = [
  spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), 'worker'], { env: workerEnv, stdio: ['ignore', 'inherit', 'inherit'] }),
  spawn(command, args, { env: { ...process.env, EVE_DEDICATED_WORKER: 'true' }, stdio: 'inherit' }),
];
let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
  }, 4_000).unref();
}
for (const child of children) {
  child.on('exit', (code) => shutdown(code || 1));
  child.on('error', () => shutdown(1));
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
