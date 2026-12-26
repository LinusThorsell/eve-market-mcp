import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    '/app/src/container.js', 'tunnel-client', 'run', '--mcp.command=eve-market stdio', '--mcp.stdio-send-initialized-notification', '--health.listen-addr=127.0.0.1:8080',
    '--control-plane.api-key=env:CONTROL_PLANE_API_KEY', 'tunnel-key=set',
  ]);
  for (const args of [['stdio'], ['worker'], ['login'], ['logout']]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    const argv = { stdio: [], worker: ['worker'], login: ['login', '--manual'], logout: ['logout'] }[args[0]];
    assert.deepEqual(result.stdout.trim().split('\n'), ['/app/src/index.js', ...argv, 'tunnel-key=']);
  }
  const extended = run(['login', '--with-skills-and-assets']);
  assert.equal(extended.status, 0, extended.stderr);
  assert.match(extended.stdout, /login\n--manual\n--with-skills-and-assets\n/);
  const missing = run([], { ...env, CONTROL_PLANE_TUNNEL_ID: '' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /CONTROL_PLANE_TUNNEL_ID/);
});

test('updates Docker from the local build and restores the old container on a failed rollout', async (t) => {
  const script = fileURLToPath(new URL('../docker/update.sh', import.meta.url));
  const old = 'old-container-id';
  const candidate = 'new-container-id';
  const image = 'sha256:built-image';
  for (const outcome of ['healthy', 'unhealthy', 'build-failed']) {
    await t.test(outcome, (tt) => {
      const directory = mkdtempSync(join(tmpdir(), 'eve-mcp-update-'));
      tt.after(() => rmSync(directory, { recursive: true, force: true }));
      mkdirSync(join(directory, 'docker'));
      mkdirSync(join(directory, 'bin'));
      copyFileSync(script, join(directory, 'docker/update.sh'));
      writeFileSync(join(directory, '.env.docker'), 'EVE_ESI_CONTACT=test@example.org\n');
      writeFileSync(join(directory, 'flock'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      writeFileSync(join(directory, 'git'), '#!/bin/sh\nprintf "%s\\n" abc123\n', { mode: 0o700 });
      const callsFile = join(directory, 'calls');
      const mount = outcome === 'healthy' ? 'bind\t/data/eve-market\ttrue' : 'volume\teve-market-state\ttrue';
      const docker = `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const [command, subcommand, flag, template] = args;
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
if (command === 'container' && subcommand === 'inspect' && flag === '--format') {
  if (template === '{{.Id}}') console.log('${old}');
  else if (template === '{{.State.Running}}') console.log('true');
  else if (template.includes('.Mounts')) console.log(${JSON.stringify(mount)});
  else if (template.includes('.RestartPolicy')) console.log('unless-stopped');
  else if (template.includes('.NetworkMode')) console.log('eve-market-net');
  else if (template.includes('.LogConfig')) console.log('local\\nmax-size=10m\\nmax-file=3');
  else if (template === '{{.Name}}') console.log('/eve-market-mcp-old');
  else if (template.includes('.State.Health.Status')) console.log('running ${outcome}');
  else process.exit(2);
} else if (command === 'build') {
  if ('${outcome}' === 'build-failed') process.exit(1);
  writeFileSync(args[args.indexOf('--iidfile') + 1], '${image}\\n');
} else if (command === 'create') {
  console.log('${candidate}');
} else if (!['run', 'stop', 'rename', 'start', 'rm'].includes(command)) {
  process.exit(2);
}
`;
      writeFileSync(join(directory, 'bin/docker'), docker, { mode: 0o700 });
      const output = join(directory, 'stdout');
      const errors = join(directory, 'stderr');
      const stdout = openSync(output, 'w');
      const stderr = openSync(errors, 'w');
      let result;
      try {
        const args = outcome === 'healthy' ? ['--network', 'eve-market-cache'] : [];
        result = spawnSync('bash', [join(directory, 'docker/update.sh'), ...args], {
          env: { ...process.env, PATH: `${directory}/bin:${directory}:${process.env.PATH}` },
          stdio: ['ignore', stdout, stderr], timeout: 15_000,
        });
      } finally {
        closeSync(stdout);
        closeSync(stderr);
      }
      assert.ifError(result.error);
      const calls = readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse);
      const actions = calls.filter(([command]) => command !== 'container');
      if (outcome === 'build-failed') {
        assert.notEqual(result.status, 0);
        assert.deepEqual(actions.map(([command]) => command), ['build']);
        return;
      }

      const [, verify, create, stop, backUp, rename, start] = actions;
      assert.deepEqual(verify.slice(0, 5), ['run', '--rm', '--entrypoint', 'node', image]);
      assert.equal(create.at(-1), image);
      assert.equal(create[create.indexOf('--mount') + 1], outcome === 'healthy'
        ? 'type=bind,source=/data/eve-market,target=/var/lib/eve-market'
        : 'type=volume,source=eve-market-state,target=/var/lib/eve-market');
      assert.deepEqual(create.slice(create.indexOf('--restart'), create.indexOf('--restart') + 4), ['--restart', 'unless-stopped', '--env-file', '.env.docker']);
      assert.equal(create[create.indexOf('--network') + 1], outcome === 'healthy' ? 'eve-market-cache' : 'eve-market-net');
      assert.deepEqual(create.slice(create.indexOf('--log-driver'), -1), ['--log-driver', 'local', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3']);
      assert.deepEqual(stop, ['stop', old]);
      assert.equal(backUp[1], old);
      assert.match(backUp[2], /^eve-market-mcp-old-/);
      assert.deepEqual(rename, ['rename', candidate, 'eve-market-mcp']);
      assert.deepEqual(start, ['start', candidate]);
      if (outcome === 'healthy') {
        assert.equal(result.status, 0, readFileSync(errors, 'utf8'));
        assert.equal(actions.length, 7);
        assert.match(readFileSync(output, 'utf8'), /Updated eve-market-mcp/);
      } else {
        assert.notEqual(result.status, 0);
        assert.deepEqual(actions.slice(7), [['rm', '-f', candidate], ['rename', old, 'eve-market-mcp'], ['start', old]]);
        assert.match(readFileSync(errors, 'utf8'), /Restored the previous container/);
      }
    });
  }
});
