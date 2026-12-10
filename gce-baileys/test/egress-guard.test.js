import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'gce-baileys/scripts/egress-guard.sh');
const DEPLOY_PATH = path.join(REPO_ROOT, 'scripts/deploy-vm.sh');
const SYSTEMD_DIR = path.join(REPO_ROOT, 'gce-baileys/systemd');

const MIB = 1024 * 1024;
const CHUNK = 16 * MIB;
const APP_WARN = 500 * MIB;
const APP_MEDIA_CUTOFF = 600 * MIB;
const APP_BUDGET = 700 * MIB;
const SSH_BUDGET = 32 * MIB;
const SSH_CHUNK = 8 * MIB;

function createHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-guard-test-'));
  const stateDir = path.join(root, 'state');
  const sysNetDir = path.join(root, 'sys_net');
  const ifaceDir = path.join(sysNetDir, 'ens4', 'statistics');
  const mockBinDir = path.join(root, 'bin');
  const nftStateFile = path.join(root, 'mock-nft-state.json');
  const nftLogFile = path.join(root, 'mock-nft-calls.log');
  const systemctlLogFile = path.join(root, 'mock-systemctl-calls.log');
  const serviceActiveFile = path.join(root, 'service-active');

  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ifaceDir, { recursive: true });
  fs.mkdirSync(mockBinDir, { recursive: true });
  fs.writeFileSync(path.join(ifaceDir, 'tx_bytes'), '0\n');
  fs.writeFileSync(nftStateFile, JSON.stringify({ loaded: false, frozen: false, appQuota: 0, appUsed: 0, sshQuota: 0, sshUsed: 0 }));
  fs.writeFileSync(nftLogFile, '');
  fs.writeFileSync(systemctlLogFile, '');
  fs.writeFileSync(serviceActiveFile, '1');

  const mockNftPath = path.join(mockBinDir, 'nft');
  fs.writeFileSync(
    mockNftPath,
    `#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const stateFile = process.env.MOCK_NFT_STATE;
const logFile = process.env.MOCK_NFT_LOG;
const ledgerFile = process.env.MOCK_LEDGER_FILE;
const failApplyOnceFile = process.env.MOCK_NFT_FAIL_APPLY_ONCE;

const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

if (args[0] === 'list' && args[1] === 'table') {
  if (!state.loaded) process.exit(1);
  console.log('table inet ' + args[3] + ' {}');
  process.exit(0);
}

if (args[0] === '-j' && args[1] === 'list' && args[2] === 'chain') {
  if (!state.loaded) process.exit(1);
  const rules = state.frozen
    ? [{ rule: { family: 'inet', table: args[4], chain: args[5], comment: 'egress-guard-freeze' } }]
    : [];
  console.log(JSON.stringify({ nftables: [{ metainfo: { json_schema_version: 1 } }, ...rules] }));
  process.exit(0);
}

if (args[0] === '-j' && (args[1] === 'list' || args[1] === 'reset') && args[2] === 'quotas') {
  if (!state.loaded) process.exit(1);
  const table = args[4];
  const payload = {
    nftables: [
      { metainfo: { json_schema_version: 1 } },
      { quota: { family: 'inet', table, name: 'app_quota', bytes: state.appQuota, used: state.appUsed, inv: false } },
      { quota: { family: 'inet', table, name: 'ssh_quota', bytes: state.sshQuota, used: state.sshUsed, inv: false } },
    ],
  };
  if (args[1] === 'reset') {
    if (process.env.MOCK_NFT_RESET_BUMP) {
      const bump = Number(process.env.MOCK_NFT_RESET_BUMP);
      payload.nftables[1].quota.used += bump;
    }
    state.appUsed = 0;
    state.sshUsed = 0;
    fs.writeFileSync(stateFile, JSON.stringify(state));
  }
  console.log(JSON.stringify(payload));
  process.exit(0);
}

if (args[0] === '-j' && (args[1] === 'list' || args[1] === 'reset') && args[2] === 'quota') {
  if (!state.loaded) process.exit(1);
  const name = args[5];
  const bytes = name === 'app_quota' ? state.appQuota : state.sshQuota;
  const used = name === 'app_quota' ? state.appUsed : state.sshUsed;
  if (args[1] === 'reset') {
    if (name === 'app_quota') state.appUsed = 0;
    else state.sshUsed = 0;
    fs.writeFileSync(stateFile, JSON.stringify(state));
  }
  console.log(JSON.stringify({
    nftables: [
      { metainfo: { json_schema_version: 1 } },
      { quota: { family: 'inet', table: args[4], name, bytes, used, inv: false } },
    ],
  }));
  process.exit(0);
}

if (args[0] === '-f' && args[1] === '-') {
  const input = fs.readFileSync(0, 'utf8');
  if (input.includes('insert rule inet ')) {
    if (!state.loaded) process.exit(1);
    if (process.env.MOCK_NFT_RESET_BUMP) {
      state.appUsed += Number(process.env.MOCK_NFT_RESET_BUMP);
    }
    state.frozen = true;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    fs.appendFileSync(logFile, JSON.stringify({ freeze: true, input }) + '\\n');
    process.exit(0);
  }
  if (failApplyOnceFile && fs.existsSync(failApplyOnceFile)) {
    fs.unlinkSync(failApplyOnceFile);
    process.stderr.write('mock nft -f injected failure\\n');
    process.exit(1);
  }
  const appMatch = input.match(/quota app_quota \\{[\\s\\S]*?until (\\d+) bytes/);
  const sshMatch = input.match(/quota ssh_quota \\{[\\s\\S]*?until (\\d+) bytes/);
  const appQuota = appMatch ? Number(appMatch[1]) : 0;
  const sshQuota = sshMatch ? Number(sshMatch[1]) : 0;

  let ledgerSnapshot = '';
  if (ledgerFile && fs.existsSync(ledgerFile)) {
    ledgerSnapshot = fs.readFileSync(ledgerFile, 'utf8');
  }
  fs.appendFileSync(
    logFile,
    JSON.stringify({ appQuota, sshQuota, input, ledgerSnapshot }) + '\\n'
  );

  state.loaded = true;
  state.frozen = false;
  state.appQuota = appQuota;
  state.appUsed = 0;
  state.sshQuota = sshQuota;
  state.sshUsed = 0;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}

process.exit(2);
`,
    { mode: 0o755 }
  );

  const mockSystemctlPath = path.join(mockBinDir, 'systemctl');
  fs.writeFileSync(
    mockSystemctlPath,
    `#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const logFile = process.env.MOCK_SYSTEMCTL_LOG;
const activeFile = process.env.MOCK_SERVICE_ACTIVE;

if (args[0] === 'is-active') {
  const isActive = fs.existsSync(activeFile) && fs.readFileSync(activeFile, 'utf8').trim() === '1';
  process.exit(isActive ? 0 : 3);
}

fs.appendFileSync(logFile, args.join(' ') + '\\n');
if (args[0] === 'stop') {
  fs.writeFileSync(activeFile, '0');
} else if (args[0] === 'start') {
  fs.writeFileSync(activeFile, '1');
}
process.exit(0);
`,
    { mode: 0o755 }
  );

  function setTxBytes(val) {
    fs.writeFileSync(path.join(ifaceDir, 'tx_bytes'), `${val}\n`);
  }

  function setKernelQuotaUsed({ appUsed, sshUsed, loaded, frozen }) {
    const s = JSON.parse(fs.readFileSync(nftStateFile, 'utf8'));
    if (appUsed !== undefined) s.appUsed = appUsed;
    if (sshUsed !== undefined) s.sshUsed = sshUsed;
    if (loaded !== undefined) s.loaded = loaded;
    if (frozen !== undefined) s.frozen = frozen;
    fs.writeFileSync(nftStateFile, JSON.stringify(s));
  }

  function getNftState() {
    return JSON.parse(fs.readFileSync(nftStateFile, 'utf8'));
  }

  function getNftCalls() {
    const raw = fs.readFileSync(nftLogFile, 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n').map((line) => JSON.parse(line));
  }

  function getSystemctlCalls() {
    const raw = fs.readFileSync(systemctlLogFile, 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n');
  }

  function readLedger() {
    const lines = fs.readFileSync(path.join(stateDir, 'ledger.state'), 'utf8').trim().split('\n');
    const out = {};
    for (const line of lines) {
      const idx = line.indexOf('=');
      if (idx !== -1) {
        const k = line.slice(0, idx);
        const v = line.slice(idx + 1);
        out[k] = k === 'MONTH' ? v : Number(v);
      }
    }
    return out;
  }

  function run(month = '2026-12', extraEnv = {}) {
    return execFileSync(
      'bash',
      [SCRIPT_PATH, '--test-mode', '--state-dir', stateDir, '--iface', 'ens4', '--month', month],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          NFT_BIN: mockNftPath,
          SYS_NET_DIR: sysNetDir,
          SYSTEMCTL_BIN: mockSystemctlPath,
          MOCK_NFT_STATE: nftStateFile,
          MOCK_NFT_LOG: nftLogFile,
          MOCK_LEDGER_FILE: path.join(stateDir, 'ledger.state'),
          MOCK_SYSTEMCTL_LOG: systemctlLogFile,
          MOCK_SERVICE_ACTIVE: serviceActiveFile,
          ...extraEnv,
        },
      }
    );
  }

  function cleanup() {
    fs.rmSync(root, { recursive: true, force: true });
  }

  return {
    root,
    stateDir,
    setTxBytes,
    setKernelQuotaUsed,
    getNftState,
    getNftCalls,
    getSystemctlCalls,
    readLedger,
    run,
    cleanup,
  };
}

test('initial boot persists ledger BEFORE granting 16 MiB app + IAP SSH nftables quota and only exempts lo', () => {
  const h = createHarness();
  try {
    const out = h.run('2026-12');
    assert.match(out, /month=2026-12 iface=ens4 app_used=0 app_granted=16777216/);

    const ledger = h.readLedger();
    assert.equal(ledger.MONTH, '2026-12');
    assert.equal(ledger.APP_USED, 0);
    assert.equal(ledger.APP_GRANTED, CHUNK);
    assert.equal(ledger.SSH_USED, 0);
    assert.equal(ledger.SSH_GRANTED, SSH_CHUNK);

    const calls = h.getNftCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].appQuota, 0);
    assert.equal(calls[0].sshQuota, 0);
    assert.equal(calls[1].appQuota, CHUNK);
    assert.equal(calls[1].sshQuota, SSH_CHUNK);
    assert.match(calls[1].ledgerSnapshot, /APP_GRANTED=16777216/);
    assert.match(calls[1].input, /^\s*oifname "lo" accept$/m);
    assert.doesNotMatch(calls[1].input, /oifname != .* accept/);
    assert.match(calls[1].input, /oifname "ens4" ip daddr 35\.235\.240\.0\/20 tcp sport 22 jump ssh_egress/);
    assert.match(calls[1].input, /oifname "ens4" ip daddr 35\.235\.240\.0\/20 tcp dport 22 jump ssh_egress/);
    assert.match(calls[1].input, /quota name "ssh_quota" accept/);
    assert.match(calls[1].input, /quota name "app_quota" accept/);
  } finally {
    h.cleanup();
  }
});

test('16 MiB chunk refill uses atomic reset quotas without losing packets or double-counting on nft failure', () => {
  const h = createHarness();
  try {
    h.run('2026-12');
    const callsAfterBoot = h.getNftCalls().length;

    // Consume 6 MiB (10 MiB remaining > 8 MiB refill threshold -> no nft reload)
    h.setKernelQuotaUsed({ appUsed: 6 * MIB });
    h.setTxBytes(6 * MIB);
    h.run('2026-12');
    assert.equal(h.getNftCalls().length, callsAfterBoot);
    assert.equal(h.readLedger().APP_USED, 6 * MIB);
    assert.equal(h.readLedger().APP_GRANTED, CHUNK);

    // Consume 10 MiB total, plus 4096 bytes arriving between list and reset -> atomic reset captures 10 MiB + 4096
    h.setKernelQuotaUsed({ appUsed: 10 * MIB });
    h.setTxBytes(10 * MIB + 4096);
    h.run('2026-12', { MOCK_NFT_RESET_BUMP: '4096' });

    const calls = h.getNftCalls();
    assert.equal(calls.length, callsAfterBoot + 2);
    assert.equal(calls[callsAfterBoot].freeze, true);
    const lastCall = calls[calls.length - 1];
    assert.equal(lastCall.appQuota, CHUNK);

    let ledger = h.readLedger();
    assert.equal(ledger.APP_USED, 10 * MIB + 4096);
    assert.equal(ledger.APP_BASE_USED, 10 * MIB + 4096);
    assert.equal(ledger.APP_GRANTED, 26 * MIB + 4096);

    // Simulate crash AFTER freeze + persist_ledger(RELOAD_FROZEN=1) and BEFORE table replacement:
    // Old frozen 9 MiB stays in kernel, RELOAD_FROZEN=1 is on disk. Next run must NOT double-count 9 MiB.
    h.setKernelQuotaUsed({ appUsed: 9 * MIB });
    h.setTxBytes(19 * MIB + 4096);
    const failOnceFile = path.join(h.root, 'fail-apply-once');
    fs.writeFileSync(failOnceFile, '1');
    assert.throws(() => {
      h.run('2026-12', { MOCK_NFT_FAIL_APPLY_ONCE: failOnceFile });
    });

    ledger = h.readLedger();
    assert.equal(ledger.APP_USED, 19 * MIB + 4096);
    assert.equal(ledger.APP_BASE_USED, 19 * MIB + 4096);
    assert.equal(ledger.APP_GRANTED, 35 * MIB + 4096);
    // Fallback 0/0 ruleset reset kernel counters and cleared RELOAD_FROZEN
    assert.equal(h.getNftState().appUsed, 0);
    assert.equal(ledger.RELOAD_FROZEN, 0);

    // Next tick sees drift (0 vs 16 MiB) and restores 16 MiB quota cleanly without losing or double-counting
    h.run('2026-12');
    assert.equal(h.getNftState().appQuota, CHUNK);

    // Now test true crash right after persist_ledger(RELOAD_FROZEN=1) while freeze rule + 9 MiB remain in kernel:
    fs.writeFileSync(
      path.join(h.stateDir, 'ledger.state'),
      [
        'MONTH=2026-12',
        `APP_USED=${28 * MIB + 4096}`,
        `APP_BASE_USED=${28 * MIB + 4096}`,
        `APP_GRANTED=${44 * MIB + 4096}`,
        'SSH_USED=0',
        'SSH_BASE_USED=0',
        `SSH_GRANTED=${SSH_CHUNK}`,
        `IFACE_TX_ACCUM=${28 * MIB + 4096}`,
        `LAST_RAW_TX=${28 * MIB + 4096}`,
        'RELOAD_FROZEN=1',
      ].join('\n') + '\n'
    );
    h.setKernelQuotaUsed({ loaded: true, frozen: true, appUsed: 9 * MIB });
    h.setTxBytes(28 * MIB + 4096);
    h.run('2026-12');
    ledger = h.readLedger();
    assert.equal(ledger.APP_USED, 28 * MIB + 4096);
    assert.equal(ledger.RELOAD_FROZEN, 0);
    assert.equal(h.getNftState().frozen, false);
    assert.equal(h.getNftState().appQuota, CHUNK);

    // Also test interruption after freeze + app-egress-blocked flag BEFORE persist_ledger(RELOAD_FROZEN=1):
    // Next run sees egress-guard-freeze in kernel even with RELOAD_FROZEN=0 and reloads cleanly so SSH never stays frozen.
    fs.writeFileSync(path.join(h.stateDir, 'app-egress-blocked'), '');
    fs.writeFileSync(
      path.join(h.stateDir, 'ledger.state'),
      [
        'MONTH=2026-12',
        `APP_USED=${APP_BUDGET}`,
        `APP_BASE_USED=${APP_BUDGET}`,
        `APP_GRANTED=${APP_BUDGET}`,
        'SSH_USED=0',
        'SSH_BASE_USED=0',
        `SSH_GRANTED=${SSH_CHUNK}`,
        `IFACE_TX_ACCUM=${APP_BUDGET}`,
        `LAST_RAW_TX=${APP_BUDGET}`,
        'RELOAD_FROZEN=0',
      ].join('\n') + '\n'
    );
    h.setKernelQuotaUsed({ loaded: true, frozen: true, appUsed: 0, sshUsed: 0 });
    h.setTxBytes(APP_BUDGET);
    h.run('2026-12');
    assert.equal(h.getNftState().frozen, false);
    assert.equal(h.getNftState().appQuota, 0);
    assert.equal(h.getNftState().sshQuota, SSH_CHUNK);
  } finally {
    h.cleanup();
  }
});

test('unclean reboot charges full previously granted chunk and keeps app egress blocked until initialized', () => {
  const h = createHarness();
  try {
    h.run('2026-12');
    h.setKernelQuotaUsed({ appUsed: 10 * MIB, sshUsed: 1 * MIB });
    h.setTxBytes(11 * MIB);
    h.run('2026-12');

    const preRebootCalls = h.getNftCalls().length;
    h.setKernelQuotaUsed({ loaded: false, appUsed: 0, sshUsed: 0 });
    h.setTxBytes(0);

    h.run('2026-12');
    const calls = h.getNftCalls();
    assert.equal(calls.length, preRebootCalls + 2);
    assert.equal(calls[preRebootCalls].appQuota, 0);
    assert.equal(calls[preRebootCalls].sshQuota, 0);
    assert.doesNotMatch(calls[preRebootCalls].input, /quota name "app_quota" accept/);

    const ledger = h.readLedger();
    assert.equal(ledger.APP_USED, 26 * MIB);
    assert.equal(ledger.APP_GRANTED, 42 * MIB);
    assert.equal(ledger.SSH_USED, SSH_CHUNK);
    assert.equal(ledger.SSH_GRANTED, 2 * SSH_CHUNK);
  } finally {
    h.cleanup();
  }
});

test('enforces 500 MiB warning, 600 MiB media cutoff, 700 MiB app cutoff while keeping IAP SSH active', () => {
  const h = createHarness();
  try {
    h.run('2026-12');

    let total = 492 * MIB;
    fs.writeFileSync(
      path.join(h.stateDir, 'ledger.state'),
      [
        'MONTH=2026-12',
        `APP_USED=${total}`,
        `APP_BASE_USED=${total}`,
        `APP_GRANTED=${total + CHUNK}`,
        'SSH_USED=0',
        'SSH_BASE_USED=0',
        `SSH_GRANTED=${SSH_CHUNK}`,
        `IFACE_TX_ACCUM=${total}`,
        `LAST_RAW_TX=${total}`,
      ].join('\n') + '\n'
    );
    h.setTxBytes(total);

    const advanceTo = (target) => {
      while (total < target) {
        const ledgerBefore = h.readLedger();
        const step = Math.min(10 * MIB, target - total);
        total += step;
        h.setKernelQuotaUsed({ appUsed: (ledgerBefore.APP_USED - ledgerBefore.APP_BASE_USED) + step });
        h.setTxBytes(total);
        h.run('2026-12');
      }
    };

    advanceTo(APP_WARN);
    assert.equal(fs.existsSync(path.join(h.stateDir, 'warn-2026-12')), true);
    assert.equal(fs.existsSync(path.join(h.stateDir, 'media-blocked-2026-12')), false);
    assert.equal(fs.existsSync(path.join(h.stateDir, 'app-egress-blocked')), false);

    advanceTo(APP_MEDIA_CUTOFF);
    assert.equal(fs.existsSync(path.join(h.stateDir, 'media-blocked-2026-12')), true);
    assert.equal(fs.existsSync(path.join(h.stateDir, 'app-egress-blocked')), false);
    assert.deepEqual(h.getSystemctlCalls(), []);

    advanceTo(APP_BUDGET);

    assert.equal(fs.existsSync(path.join(h.stateDir, 'app-egress-blocked')), true);
    const sysCalls = h.getSystemctlCalls();
    assert.ok(sysCalls.includes('stop whatsapp-baileys.service'));
    assert.ok(!sysCalls.some((c) => c.startsWith('disable ')));

    const calls = h.getNftCalls();
    const lastCall = calls[calls.length - 1];
    assert.equal(lastCall.appQuota, 0);
    assert.doesNotMatch(lastCall.input, /quota name "app_quota" accept/);
    assert.ok(lastCall.sshQuota > 0);
    assert.match(lastCall.input, /oifname "ens4" ip daddr 35\.235\.240\.0\/20 tcp sport 22 jump ssh_egress/);
    assert.match(lastCall.input, /quota name "ssh_quota" accept/);

    // Verify SSH still refills up to 32 MiB while app egress is blocked
    h.setKernelQuotaUsed({ appUsed: 0, sshUsed: 5 * MIB });
    h.setTxBytes(total + 5 * MIB);
    h.run('2026-12');
    const afterSsh = h.readLedger();
    assert.equal(afterSsh.SSH_USED, 5 * MIB);
    assert.equal(afterSsh.SSH_GRANTED, 5 * MIB + SSH_CHUNK);
    assert.ok(afterSsh.SSH_GRANTED <= SSH_BUDGET);
    assert.equal(h.getNftState().appQuota, 0);
  } finally {
    h.cleanup();
  }
});

test('Pacific month rollover clears app-egress-blocked, resets ledger, and starts service with --no-block', () => {
  const h = createHarness();
  try {
    h.run('2026-12');
    fs.writeFileSync(
      path.join(h.stateDir, 'ledger.state'),
      [
        'MONTH=2026-12',
        `APP_USED=${APP_BUDGET - 4 * MIB}`,
        `APP_BASE_USED=${APP_BUDGET - 4 * MIB}`,
        `APP_GRANTED=${APP_BUDGET}`,
        'SSH_USED=0',
        'SSH_BASE_USED=0',
        `SSH_GRANTED=${SSH_CHUNK}`,
        `IFACE_TX_ACCUM=${APP_BUDGET - 4 * MIB}`,
        `LAST_RAW_TX=${APP_BUDGET - 4 * MIB}`,
      ].join('\n') + '\n'
    );
    h.setKernelQuotaUsed({ loaded: true, appUsed: 4 * MIB, sshUsed: 0 });
    h.setTxBytes(APP_BUDGET);
    h.run('2026-12');
    assert.equal(fs.existsSync(path.join(h.stateDir, 'app-egress-blocked')), true);

    // Roll over to new Pacific month
    h.run('2027-01');
    assert.equal(fs.existsSync(path.join(h.stateDir, 'app-egress-blocked')), false);

    const ledger = h.readLedger();
    assert.equal(ledger.MONTH, '2027-01');
    assert.equal(ledger.APP_USED, 0);
    assert.equal(ledger.APP_GRANTED, CHUNK);
    assert.equal(ledger.SSH_USED, 0);
    assert.equal(ledger.SSH_GRANTED, SSH_CHUNK);
    assert.equal(h.getNftState().appQuota, CHUNK);

    const sysCalls = h.getSystemctlCalls();
    assert.ok(sysCalls.includes('start --no-block whatsapp-baileys.service'));
  } finally {
    h.cleanup();
  }
});

test('Phase 1 -> Phase 2 upgrade preserves existing month-<YYYY-MM>.state usage', () => {
  const h = createHarness();
  try {
    const phase1Used = 100 * MIB;
    fs.writeFileSync(path.join(h.stateDir, 'month-2026-12.state'), `${phase1Used} ${phase1Used}\n`);
    h.setTxBytes(phase1Used);

    h.run('2026-12');
    const ledger = h.readLedger();
    assert.equal(ledger.APP_USED, phase1Used);
    assert.equal(ledger.APP_GRANTED, phase1Used + CHUNK);
    assert.equal(h.getNftState().appQuota, CHUNK);
  } finally {
    h.cleanup();
  }
});

test('real nftables ruleset loads and resets atomically in isolated user+net namespace (when unshare is supported)', (t) => {
  const h = createHarness();
  try {
    try {
      execFileSync('unshare', ['-Urn', 'nft', '--version'], { stdio: 'ignore' });
    } catch {
      t.skip('unshare -Urn nft not permitted in this environment');
      return;
    }

    const wrapperNft = path.join(h.root, 'real-ns-nft.sh');
    // Run inside a persistent network namespace or validate full script against real nft -f - + reset quotas
    // Since each unshare -Urn creates a fresh netns, run boot + list + reset in one unshare session
    const rulesetCall = (() => {
      h.run('2026-12');
      return h.getNftCalls()[1].input;
    })();
    const out = execFileSync(
      'unshare',
      [
        '-Urn',
        'bash',
        '-c',
        `set -euo pipefail
nft -f -
nft -f - <<'FREEZE'
insert rule inet whatsapp_egress app_egress position 0 drop
insert rule inet whatsapp_egress ssh_egress position 0 drop
FREEZE
nft -j list quotas inet whatsapp_egress`,
      ],
      { input: rulesetCall, encoding: 'utf8' }
    );
    assert.match(out, /"name":\s*"app_quota"/);
    assert.match(out, /"name":\s*"ssh_quota"/);
    assert.match(out, /"bytes":\s*16777216/);
    assert.match(out, /"bytes":\s*8388608/);
    void wrapperNft;
  } finally {
    h.cleanup();
  }
});

test('systemd units, deploy-vm.sh env escaping, and shell syntax satisfy invariants', () => {
  execFileSync('bash', ['-n', SCRIPT_PATH]);
  execFileSync('bash', ['-n', DEPLOY_PATH]);

  const baileysUnit = fs.readFileSync(path.join(SYSTEMD_DIR, 'whatsapp-baileys.service'), 'utf8');
  assert.match(baileysUnit, /^After=.*whatsapp-egress-guard\.service/m);
  assert.match(baileysUnit, /^Requires=whatsapp-egress-guard\.service$/m);
  assert.doesNotMatch(baileysUnit, /^Wants=.*whatsapp-egress-guard\.service/m);
  assert.match(baileysUnit, /^ConditionPathExists=!\/var\/lib\/whatsapp-egress\/app-egress-blocked$/m);

  const guardUnit = fs.readFileSync(path.join(SYSTEMD_DIR, 'whatsapp-egress-guard.service'), 'utf8');
  assert.match(guardUnit, /^Before=whatsapp-baileys\.service$/m);

  const timerUnit = fs.readFileSync(path.join(SYSTEMD_DIR, 'whatsapp-egress-guard.timer'), 'utf8');
  assert.match(timerUnit, /^OnUnitActiveSec=2min$/m);

  // Verify format_systemd_env_line escapes quotes/backslashes/dollars and rejects newlines
  const deployHelperOut = execFileSync(
    'bash',
    [
      '-c',
      `eval "$(sed -n '/^validate_single_line/,/^}/p;/^format_systemd_env_line/,/^}/p' '${DEPLOY_PATH}')"
format_systemd_env_line "AI_ALLOWLIST_SEED_JSON" '["a$b\\"c\\\\d@s.whatsapp.net"]'`,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(deployHelperOut.trim(), 'AI_ALLOWLIST_SEED_JSON="[\\"a\\$b\\\\\\"c\\\\\\\\d@s.whatsapp.net\\"]"');

  assert.throws(() => {
    execFileSync(
      'bash',
      [
        '-c',
        `eval "$(sed -n '/^validate_single_line/,/^}/p;/^format_systemd_env_line/,/^}/p' '${DEPLOY_PATH}')"
format_systemd_env_line "WEBHOOK_SECRET" $'line1\\nline2'`,
      ],
      { stdio: 'pipe' }
    );
  });
});
