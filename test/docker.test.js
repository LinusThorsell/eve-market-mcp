import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('starts the tunnel by default and isolates its runtime key from EVE commands', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-entrypoint-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stub = '#!/bin/sh\nprintf "%s\\n" "$@"\nprintf "tunnel-key=%s\\n" "${CONTROL_PLANE_API_KEY:+set}"\n';
  for (const command of ['node', 'tunnel-client']) {
    writeFileSync(join(directory, command), stub, { mode: 0o700 });
  }
  const entrypoint = fileURLToPath(new URL('../docker/entrypoint.sh', import.meta.url));
  const env = {
    PATH: `${directory}:${process.env.PATH}`, EVE_ESI_CONTACT: 'test@example.org',
    CONTROL_PLANE_API_KEY: 'test-key', CONTROL_PLANE_TUNNEL_ID: 'test-tunnel-id',
  };
  const run = (args, environment = env) => spawnSync('/bin/sh', [entrypoint, ...args], { env: environment, encoding: 'utf8' });
  const tunnel = run([]);
  assert.equal(tunnel.status, 0, tunnel.stderr);
  assert.deepEqual(tunnel.stdout.trim().split('\n'), [
    'run', '--mcp.command=eve-market stdio', '--health.listen-addr=127.0.0.1:8080',
    '--control-plane.api-key=env:CONTROL_PLANE_API_KEY', 'tunnel-key=set',
  ]);
  for (const args of [['stdio'], ['login'], ['logout']]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    const argv = { stdio: [], login: ['login', '--manual'], logout: ['logout'] }[args[0]];
    assert.deepEqual(result.stdout.trim().split('\n'), ['/app/src/index.js', ...argv, 'tunnel-key=']);
  }
  const extended = run(['login', '--with-skills-and-assets']);
  assert.equal(extended.status, 0, extended.stderr);
  assert.match(extended.stdout, /login\n--manual\n--with-skills-and-assets\n/);
  const missing = run([], { ...env, CONTROL_PLANE_TUNNEL_ID: '' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /CONTROL_PLANE_TUNNEL_ID/);
});
