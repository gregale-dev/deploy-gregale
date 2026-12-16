import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASH = process.env.TEST_BASH || 'bash';
// The API returns deployment ids as dashed UUIDs.
const DEPLOYMENT_ID = '0cb262a0-542b-4f7b-bbd7-1c702d8b4ac3';
const LEGACY_DEPLOYMENT_ID = '0123456789abcdef0123456789abcdef';
const SECRET = 'grg_test_secret_do_not_leak_0123456789';

// run.sh expands empty arrays under `set -u`, which needs bash 4.4 or newer.
// GitHub-hosted runners have bash 5; macOS ships 3.2.
function bashSupportsRunScript() {
  const out = execFileSync(BASH, ['-c', 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'], { encoding: 'utf8' }).trim();
  const [major, minor] = out.split('.').map(Number);
  return major > 4 || (major === 4 && minor >= 4);
}

function readUpstream() {
  const entries = fs.readFileSync(path.join(ROOT_DIR, 'UPSTREAM'), 'utf8').trim().split('\n').map((l) => l.split('='));
  return Object.fromEntries(entries);
}

// A stand-in CLI: prints a queued receipt for `deploy`, a live status for
// `deployment wait`, and records every invocation.
function writeFakeCli(dir, { failDeploy = false, id = DEPLOYMENT_ID } = {}) {
  const bin = path.join(dir, 'fake-gregale');
  const log = path.join(dir, 'cli.log');
  const body = [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${log}"`,
    'case " $* " in',
    '  *" --version "*) echo "gregale v0.1.18-test" ;;',
    failDeploy
      ? '  *" deploy "*) echo \'{"type":"about:blank","title":"Unauthorized","status":401,"code":"unauthorized","detail":"API key is not valid"}\' >&2; exit 1 ;;'
      : `  *" deploy "*) echo '{"stage_state":{"current":"source_download","history":[]},"id":"${id}","app_id":"6c0faafe-0c0e-4a6e-b978-83eba23deac9","status":"building","session_id":"2b2064bf2aa931b250f30f26e98d7d92"}' ;;`,
    '  *" deployment wait "*) echo \'{"status":"live"}\' ;;',
    '  *) echo "unexpected: $*" >&2; exit 64 ;;',
    'esac',
    '',
  ].join('\n');
  fs.writeFileSync(bin, body, { mode: 0o755 });
  return { bin, log };
}

function prepare(tmp, bin, extraEnv = {}) {
  const ghOutput = path.join(tmp, 'prepare_output');
  fs.writeFileSync(ghOutput, '');
  const result = spawnSync(BASH, [path.join(ROOT_DIR, 'src/prepare.sh')], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      ACTION_PATH: ROOT_DIR,
      GREGALE_BIN: bin,
      GREGALE_CLI_VERSION: 'gregale v0.1.18-test',
      RUNNER_TEMP: tmp,
      GITHUB_OUTPUT: ghOutput,
      ...extraEnv,
    },
  });
  const match = fs.readFileSync(ghOutput, 'utf8').match(/^path=(.+)$/m);
  return { result, stage: match ? match[1] : '' };
}

function runScript(stage, tmp, command, env) {
  const ghOutput = path.join(tmp, `${command}_output`);
  const summary = path.join(tmp, `${command}_summary`);
  fs.writeFileSync(ghOutput, '');
  fs.writeFileSync(summary, '');
  const result = spawnSync(BASH, [path.join(stage, 'src/run.sh'), command], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      ACTION_PATH: stage,
      RUNNER_TEMP: tmp,
      GITHUB_OUTPUT: ghOutput,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  return { result, output: fs.readFileSync(ghOutput, 'utf8') };
}

const deployEnv = {
  FAAS_API: 'https://api.gregale.test',
  FAAS_TOKEN: SECRET,
  INPUT_APP: 'my-api',
  INPUT_REPO: 'acme/my-api',
  INPUT_REF: 'a'.repeat(40),
  INPUT_REF_EXPLICIT: 'true',
  INPUT_FORMAT: 'tarball',
  INPUT_ROLLOUT: 'standard',
  INPUT_WAIT_TIMEOUT: '60',
  INPUT_DEPLOYED_BY: 'octocat',
};

describe('deploy-gregale composite action', () => {
  it('passes bash -n on every script', () => {
    for (const dir of ['src', 'scripts']) {
      for (const file of fs.readdirSync(path.join(ROOT_DIR, dir)).filter((f) => f.endsWith('.sh'))) {
        execFileSync('bash', ['-n', path.join(ROOT_DIR, dir, file)]);
      }
    }
  });

  it('keeps GitHub expressions out of run: lines and pins the setup Action to a commit', () => {
    const yml = fs.readFileSync(path.join(ROOT_DIR, 'action.yml'), 'utf8');
    assert.match(yml, /using:\s*"composite"/);
    for (const line of yml.split('\n').filter((l) => /^\s*run:/.test(l))) {
      assert.equal(/\$\{\{/.test(line), false, `Unsafe interpolation in run line: ${line}`);
    }
    assert.match(yml, /uses: gregale-dev\/setup-gregale@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
    assert.match(yml, /FAAS_TOKEN:\s*\$\{\{\s*inputs\.api-key\s*\}\}/);
  });

  it('pins the CLI to the release the shared scripts came from', () => {
    const upstream = readUpstream();
    assert.match(upstream.tag, /^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    assert.match(upstream.commit, /^[0-9a-f]{40}$/);
    const yml = fs.readFileSync(path.join(ROOT_DIR, 'action.yml'), 'utf8');
    const pin = yml.match(/default: "([^"]*)" # cli-version-pin/);
    assert.ok(pin, 'cli-version pin line missing from action.yml');
    assert.equal(pin[1], upstream.tag);
  });

  it('documents every input and output of action.yml in the README', () => {
    const yml = fs.readFileSync(path.join(ROOT_DIR, 'action.yml'), 'utf8');
    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
    const section = (name, next) => yml.slice(yml.indexOf(`\n${name}:\n`), yml.indexOf(`\n${next}:\n`));
    const keys = (text) => [...text.matchAll(/^  ([a-z][a-z-]*):$/gm)].map((m) => m[1]);
    const inputs = keys(section('inputs', 'outputs'));
    const outputs = keys(section('outputs', 'runs'));
    assert.ok(inputs.includes('app') && inputs.includes('cli-version'));
    assert.ok(outputs.includes('deployment-id'));
    for (const key of [...inputs, ...outputs]) {
      assert.ok(readme.includes(`| \`${key}\` |`), `README does not document ${key}`);
    }
  });

  it('stages the scripts, the CLI and its version', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gregale-test-'));
    try {
      const { bin } = writeFakeCli(tmp);
      const { result, stage } = prepare(tmp, bin);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(stage.startsWith(tmp), `stage ${stage} is not under RUNNER_TEMP`);
      for (const file of ['run.sh', 'cli.sh', 'annotate.sh']) {
        assert.deepEqual(fs.readFileSync(path.join(stage, 'src', file)), fs.readFileSync(path.join(ROOT_DIR, 'src', file)));
      }
      assert.equal(fs.readFileSync(path.join(stage, 'src/version.txt'), 'utf8'), 'v0.1.18-test\n');
      assert.equal(execFileSync(path.join(stage, 'bin/gregale'), ['--version'], { encoding: 'utf8' }).trim(), 'gregale v0.1.18-test');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('fails clearly when the setup step reported no CLI', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gregale-test-'));
    try {
      const { result, stage } = prepare(tmp, path.join(tmp, 'missing'));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /::error::gregale CLI not found/);
      assert.equal(stage, '');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates inputs through the staged scripts', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gregale-test-'));
    try {
      const { bin } = writeFakeCli(tmp);
      const { stage } = prepare(tmp, bin);
      const ok = runScript(stage, tmp, 'validate', { FAAS_TOKEN: SECRET, INPUT_APP: 'my-api', INPUT_FORMAT: 'tarball', INPUT_ROLLOUT: 'standard' });
      assert.equal(ok.result.status, 0, ok.result.stderr + ok.result.stdout);
      assert.match(ok.result.stdout, /gregale CLI version: v0\.1\.18-test/);

      const noApp = runScript(stage, tmp, 'validate', { FAAS_TOKEN: SECRET, INPUT_APP: '' });
      assert.notEqual(noApp.result.status, 0);
      assert.match(noApp.result.stdout + noApp.result.stderr, /missing required input: app/);

      const noAuth = runScript(stage, tmp, 'validate', { INPUT_APP: 'my-api' });
      assert.notEqual(noAuth.result.status, 0);
      assert.match(noAuth.result.stdout + noAuth.result.stderr, /id-token: write/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('deploys, waits, and writes outputs without leaking the key', { skip: !bashSupportsRunScript() && 'needs bash 4.4+ (set TEST_BASH)' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gregale-test-'));
    try {
      const { bin, log } = writeFakeCli(tmp);
      const { stage } = prepare(tmp, bin);

      const waited = runScript(stage, tmp, 'deploy', { ...deployEnv, INPUT_WAIT: 'true' });
      assert.equal(waited.result.status, 0, waited.result.stderr + waited.result.stdout);
      assert.match(waited.output, /^cli-version=v0\.1\.18-test$/m);
      assert.match(waited.output, /^app-slug=my-api$/m);
      assert.match(waited.output, new RegExp(`^deployment-id=${DEPLOYMENT_ID}$`, 'm'));
      assert.match(waited.output, new RegExp(`^url=https://api\\.gregale\\.test/v1/apps/my-api/deployments/${DEPLOYMENT_ID}$`, 'm'));
      assert.match(waited.output, /^status=live$/m);

      const calls = fs.readFileSync(log, 'utf8');
      assert.match(calls, /deploy --json --no-wait --name my-api --repo acme\/my-api --ref a{40} --deployed-by octocat/);
      assert.match(calls, new RegExp(`--json deployment wait ${DEPLOYMENT_ID} --timeout`));

      const queued = runScript(stage, tmp, 'deploy', { ...deployEnv, INPUT_WAIT: 'false' });
      assert.equal(queued.result.status, 0, queued.result.stderr + queued.result.stdout);
      assert.match(queued.output, /^status=queued$/m);

      for (const text of [waited.output, waited.result.stdout, waited.result.stderr, queued.output, calls]) {
        assert.equal(text.includes(SECRET), false, 'API key leaked');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('still accepts a deployment id without dashes', { skip: !bashSupportsRunScript() && 'needs bash 4.4+ (set TEST_BASH)' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gregale-test-'));
    try {
      const { bin } = writeFakeCli(tmp, { id: LEGACY_DEPLOYMENT_ID });
      const { stage } = prepare(tmp, bin);
      const queued = runScript(stage, tmp, 'deploy', { ...deployEnv, INPUT_WAIT: 'false' });
      assert.equal(queued.result.status, 0, queued.result.stderr + queued.result.stdout);
      assert.match(queued.output, new RegExp(`^deployment-id=${LEGACY_DEPLOYMENT_ID}$`, 'm'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('fails with a message when the CLI output has no deployment id', { skip: !bashSupportsRunScript() && 'needs bash 4.4+ (set TEST_BASH)' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gregale-test-'));
    try {
      const { bin } = writeFakeCli(tmp, { id: 'not-an-id' });
      const { stage } = prepare(tmp, bin);
      const broken = runScript(stage, tmp, 'deploy', { ...deployEnv, INPUT_WAIT: 'false' });
      assert.notEqual(broken.result.status, 0);
      assert.match(broken.result.stderr, /::error::could not extract deployment id/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports the API problem code when the deploy is refused', { skip: !bashSupportsRunScript() && 'needs bash 4.4+ (set TEST_BASH)' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gregale-test-'));
    try {
      const { bin } = writeFakeCli(tmp, { failDeploy: true });
      const { stage } = prepare(tmp, bin);
      const refused = runScript(stage, tmp, 'deploy', { ...deployEnv, INPUT_WAIT: 'false' });
      assert.notEqual(refused.result.status, 0);
      assert.equal(/^deployment-id=/m.test(refused.output), false);

      const annotate = spawnSync(BASH, [path.join(ROOT_DIR, 'src/annotate.sh')], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, ACTION_PATH: ROOT_DIR, RUNNER_TEMP: tmp },
      });
      assert.equal(annotate.status, 0, annotate.stderr);
      assert.match(annotate.stdout, /::error file=action\.yml,line=1::code=unauthorized — API key is not valid/);
      assert.equal((annotate.stdout + refused.result.stdout + refused.result.stderr).includes(SECRET), false, 'API key leaked');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
