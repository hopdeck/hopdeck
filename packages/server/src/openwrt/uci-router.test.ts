// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { fw4LogOrigin, openwrtFirewall } from '@hopdeck/core';
import { connect } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeployTarget } from '../firewall/deploy.ts';
import { readPacketLog } from '../firewall/packet-log.ts';
import { SshExecutor } from '../hosts/ssh.ts';
import { hostTarget, testHost } from '../testing/test-host.ts';
import { dhcpHosts, readConfig, UciPlans } from './uci-plans.ts';

const STOP_SERVER = 'start-stop-daemon --stop --quiet --pidfile /tmp/hd-www.pid --remove-pidfile 2>/dev/null; true';

// Against the router of dev/vm-host/router.sh, with a client behind it: what goes through the router.
describe.skipIf(testHost?.client === undefined)('a port forward through the test router to the client behind it', { timeout: 120_000 }, () => {
  let router: DeployTarget;
  let client: SshExecutor;
  const plans = new UciPlans({ seconds: 20 });
  const wan = testHost?.address ?? '';
  const sh = async (executor: { exec(argv: string[]): Promise<{ stdout: string; stderr: string }> }, script: string) => {
    const result = await executor.exec(['sh', '-c', script]);
    return `${result.stdout}${result.stderr}`.trim();
  };
  const removeForward = async () => {
    const config = await readConfig(router, 'firewall', undefined);
    const forward = openwrtFirewall(config).redirects.find((redirect) => redirect.name === 'hd-router-web');
    if (forward === undefined) return;
    const plan = await plans.prepare(router, 'firewall', [{ kind: 'delete', section: forward.section.name }]);
    await plans.apply(plan.id, router);
    await plans.confirm(plan.id, router);
  };

  beforeAll(async () => {
    const dir = await mkdtemp(`${tmpdir()}/hopdeck-router-`);
    router = await hostTarget('root', dir);
    client = new SshExecutor({ destination: 'hopdeck-test-client', controlDir: dir, configFile: testHost!.sshConfig });
    await removeForward();
    // By a pid file: a pattern for pkill would match the shell that runs it too.
    await sh(client, `${STOP_SERVER}; mkdir -p /tmp/hd-www && echo "served behind the router" > /tmp/hd-www/index.html; start-stop-daemon --start --background --make-pidfile --pidfile /tmp/hd-www.pid --exec /usr/bin/python3 -- -m http.server 80 --directory /tmp/hd-www; sleep 1`);
  });

  afterAll(async () => {
    await removeForward().catch(() => undefined);
    await sh(client, `${STOP_SERVER}; rm -rf /tmp/hd-www`).catch(() => undefined);
  });

  it('knows the client by its lease', async () => {
    expect(await dhcpHosts(router)).toContainEqual(expect.objectContaining({ ip: testHost!.client!.address, static: false }));
  });

  it('forwards from the WAN to the client, and back to it from inside by the WAN address', async () => {
    const before = await fetch(`http://${wan}:8080/`, { signal: AbortSignal.timeout(3000) }).then(
      () => 'answered',
      () => 'no answer',
    );
    expect(before).toBe('no answer');

    const plan = await plans.prepare(router, 'firewall', [
      {
        kind: 'add',
        type: 'redirect',
        ref: 'new-1',
        values: { name: 'hd-router-web', target: 'DNAT', src: 'wan', src_dport: '8080', dest: 'lan', dest_ip: testHost!.client!.address, dest_port: '80', proto: ['tcp'] },
      },
    ]);
    expect((await plans.apply(plan.id, router)).state).toBe('awaiting-confirmation');
    expect((await plans.confirm(plan.id, router)).state).toBe('confirmed');

    // From this machine, on the router's WAN side.
    const answer = await fetch(`http://${wan}:8080/`, { signal: AbortSignal.timeout(5000) }).then((response) => response.text());
    expect(answer.trim()).toBe('served behind the router');
    // NAT loopback: the client reaches itself by the router's outside address.
    expect(await sh(client, `python3 -c "import urllib.request; print(urllib.request.urlopen('http://${wan}:8080/', timeout=5).read().decode().strip())"`)).toBe('served behind the router');
  });
});

// On the test router's own kernel: what a zone logs, and what a NAT rule counts.
describe.skipIf(testHost?.client === undefined)('logs and NAT rules on the test router', { timeout: 120_000 }, () => {
  let router: DeployTarget;
  let client: SshExecutor;
  const plans = new UciPlans({ seconds: 20 });
  const wan = testHost?.address ?? '';
  const change = async (changes: Parameters<UciPlans['prepare']>[2]) => {
    const plan = await plans.prepare(router, 'firewall', changes);
    expect(plan.validation).toEqual({ ok: true, message: '' });
    await plans.apply(plan.id, router);
    expect((await plans.confirm(plan.id, router)).state).toBe('confirmed');
  };
  const wanZone = async () => openwrtFirewall(await readConfig(router, 'firewall', undefined)).zones.find((zone) => zone.name === 'wan')!;
  const natRule = async () => openwrtFirewall(await readConfig(router, 'firewall', undefined)).nats.find((nat) => nat.name === 'hd-router-nat');

  beforeAll(async () => {
    const dir = await mkdtemp(`${tmpdir()}/hopdeck-router-logs-`);
    router = await hostTarget('root', dir);
    client = new SshExecutor({ destination: 'hopdeck-test-client', controlDir: dir, configFile: testHost!.sshConfig });
    const nat = await natRule();
    if (nat !== undefined) await change([{ kind: 'delete', section: nat.section.name }]);
  });

  afterAll(async () => {
    const zone = await wanZone().catch(() => undefined);
    if (zone !== undefined && zone.log) await change([{ kind: 'unset', section: zone.section.name, options: ['log'] }]).catch(() => undefined);
    const nat = await natRule().catch(() => undefined);
    if (nat !== undefined) await change([{ kind: 'delete', section: nat.section.name }]).catch(() => undefined);
  });

  it('reads what the wan zone turns away from the kernel log, and knows the zone by the prefix', async () => {
    const zone = await wanZone();
    await change([{ kind: 'set', section: zone.section.name, values: { log: '1' } }]);
    // From this machine, on the WAN side: a port the router does not open.
    await new Promise<void>((resolve) => {
      const socket = connect({ host: wan, port: 4444, timeout: 3000 });
      const done = () => {
        socket.destroy();
        resolve();
      };
      socket.on('error', done).on('timeout', done).on('connect', done);
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const log = await readPacketLog(router.access, undefined);
    expect(log.source).toEqual({ kind: 'logread' });
    const entry = log.entries.find((candidate) => candidate.dport === 4444 && candidate.prefix === 'reject wan in: ');
    expect(entry).toBeDefined();
    const config = await readConfig(router, 'firewall', undefined);
    expect(fw4LogOrigin(openwrtFirewall(config), config.sections, entry!.prefix)).toEqual({ kind: 'zone', zone: 'wan', direction: 'in', verdict: 'reject' });
  });

  it('counts what a NAT rule rewrites, for the client leaving through wan', async () => {
    await change([{ kind: 'add', type: 'nat', values: { name: 'hd-router-nat', src: 'wan', src_ip: testHost!.client!.address, target: 'MASQUERADE' } }]);
    // procd reloads the firewall once more a moment after rpcd applied a change, which starts the counters afresh.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const gateway = (await router.executor.exec(['sh', '-c', "ip route show default | awk '{print $3; exit}'"])).stdout.trim();
    expect(gateway).not.toBe('');
    await client.exec(['ping', '-c', '3', '-W', '2', gateway]);
    const chain = (await router.executor.exec(['nft', 'list', 'chain', 'inet', 'fw4', 'srcnat_wan'])).stdout;
    const rule = chain.split('\n').find((line) => line.includes('comment "!fw4: hd-router-nat"'));
    expect(rule).toMatch(/masquerade/);
    expect(Number(/counter packets (\d+)/.exec(rule ?? '')?.[1])).toBeGreaterThan(0);
  });
});
