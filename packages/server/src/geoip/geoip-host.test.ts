// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { emptyGeoConfig, geoTable, newGeoPolicy, type CountryRanges, type GeoIpConfig } from '@hopdeck/core';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Deployments, readTable } from '../firewall/deploy.ts';
import { fileContext, persistChange, planPersist, type PersistTarget } from '../firewall/persist.ts';
import { hostTarget, testHost } from '../testing/test-host.ts';

const MAIN_CONFIG: Record<string, string> = { debian: '/etc/nftables.conf', alma: '/etc/sysconfig/nftables.conf', alpine: '/etc/nftables.nft' };

/**
 * A made-up country of 20,000 IPv4 networks and 2,000 IPv6 ones on a VM, as
 * large countries are, which root there loads. An unprivileged container, as
 * the other test hosts are, cannot enlarge nft's netlink buffer and refuses a
 * transaction past about 5,000 ranges ("Message too long"): 4,000 and 400 there.
 */
const SIZE = testHost?.vmid === undefined ? 4_000 : 20_000;

function bigCountry(): CountryRanges {
  // Every other network, so that nft's auto-merge has nothing to join.
  const v4 = Array.from({ length: SIZE }, (_, index) => `${1 + Math.floor((index * 2) / 65536)}.${Math.floor((index * 2) / 256) % 256}.${(index * 2) % 256}.0/24`);
  const v6 = Array.from({ length: SIZE / 10 }, (_, index) => `2001:db8:${(index * 2).toString(16)}::/48`);
  return { v4, v6 };
}

describe.skipIf(testHost?.platform !== 'linux')('GeoIP on the test host', { timeout: 180_000 }, () => {
  let root: PersistTarget & { deploy: Awaited<ReturnType<typeof hostTarget>> };
  let original: string | undefined;
  const systemd = testHost?.init === 'systemd';
  const main = MAIN_CONFIG[testHost?.system.replace(/\d+$/, '') ?? ''] ?? '';
  const directory = main === '/etc/nftables.nft';
  const file = directory ? '/etc/nftables.d/inet-hopdeck_geoip.nft' : '/etc/nftables.d/hopdeck-geoip.nft';
  const countries = { XA: bigCountry(), XB: { v4: ['192.0.2.0/24'], v6: ['2001:db8:ffff::/48'] } };
  const config: GeoIpConfig = {
    ...emptyGeoConfig(),
    policies: [
      { ...newGeoPolicy('p1'), name: 'No XA', countries: ['XA'] },
      { ...newGeoPolicy('p2'), name: 'SSH from XB', kind: 'allow', countries: ['XB'], hooks: ['input'], ports: { protocols: ['tcp'], ports: '2222' } },
    ],
  };
  const deployments = new Deployments({
    seconds: 60,
    fileContext: (_target, family, name, shown) => fileContext(root, family, name, shown),
    planPersist: (_target, inputs) => planPersist(root, inputs),
    afterConfirm: (_view, _target, persist) => persistChange(root, persist.inputs, persist.basis!, persist.choices),
  });
  const sh = async (script: string, ...args: string[]) => (await root.executor.exec(['sh', '-c', script, 'sh', ...args])).stdout;
  const reload = async () => {
    const done = await root.executor.exec(systemd ? ['systemctl', 'restart', 'nftables.service'] : ['rc-service', 'nftables', 'restart']);
    if (done.exitCode !== 0) throw new Error(`the firewall service did not start: ${done.stderr}`);
  };
  const keep = async (changes: Parameters<Deployments['prepare']>[1]) => {
    const planned = await deployments.prepare(root.deploy, changes);
    expect(planned.validation).toEqual({ ok: true, message: '' });
    await deployments.apply(planned.id, root.deploy);
    return { planned, kept: await deployments.confirm(planned.id, root.deploy) };
  };

  beforeAll(async () => {
    const deploy = await hostTarget('root', await mkdtemp(`${tmpdir()}/hopdeck-geoip-`));
    root = { kind: 'ssh', executor: deploy.executor, access: deploy.access, facts: deploy.facts, deploy };
    original = await sh('cat "$1"', main);
  });

  afterAll(async () => {
    if (original !== undefined) await sh('printf "%s" "$2" > "$1"', main, original);
    await sh('rm -f "$1"; rm -rf /var/lib/hopdeck/firewall/backups', file);
    await reload().catch(() => undefined);
  });

  it('loads a large table into a file of its own, which the configuration includes, and keeps it across a reload', async () => {
    const definition = geoTable(config, countries)!;
    const { planned, kept } = await keep([{ kind: 'replace', family: 'inet', table: 'hopdeck_geoip', definition }]);
    // The review counts the ranges rather than listing them.
    expect(planned.tables[0]!.diff.some((line) => line.text.includes(`… ${SIZE} elements …`))).toBe(true);
    expect(planned.persist?.tables[0]).toMatchObject({ how: 'new-file', file, ...(directory ? {} : { include: { file: main } }) });
    expect(kept.persisted).toMatchObject({ written: directory ? [file] : [file, main] });
    if (!directory) expect(await sh('cat "$1"', main)).toContain(`include "${file}"`);

    await reload();
    const live = (await readTable(root.access, 'inet', 'hopdeck_geoip'))!.text;
    expect(live).toContain('type filter hook input priority filter - 10; policy accept;');
    expect(live).toContain('tcp dport 2222 ip saddr != @p2_v4 counter packets 0 bytes 0 drop comment "SSH from XB"');
    const count = await sh("nft -j list set inet hopdeck_geoip p1_v4 | grep -o '\"prefix\"' | wc -l");
    expect(Number(count)).toBe(SIZE);
  });

  // A VM only: a container has no boot of its own.
  it.skipIf(testHost?.vmid === undefined)('is there again after a real reboot, loaded by the configuration at boot', async () => {
    await root.executor.exec(['sh', '-c', '(sleep 1; reboot) >/dev/null 2>&1 &']);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    let back: Awaited<ReturnType<typeof hostTarget>> | undefined;
    for (let attempt = 0; attempt < 30 && back === undefined; attempt += 1) {
      back = await hostTarget('root', await mkdtemp(`${tmpdir()}/hopdeck-geoip-`)).then(
        async (target) => ((await target.executor.exec(['true'])).exitCode === 0 ? target : undefined),
        () => undefined,
      );
      if (back === undefined) await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    expect(back).toBeDefined();
    root = { kind: 'ssh', executor: back!.executor, access: back!.access, facts: back!.facts, deploy: back! };
    expect(Number(await sh('cut -d. -f1 /proc/uptime'))).toBeLessThan(300);
    const count = await sh("nft -j list set inet hopdeck_geoip p1_v4 | grep -o '\"prefix\"' | wc -l");
    expect(Number(count)).toBe(SIZE);
  });

  it('takes the table out with its file and the include, when no policy is left', async () => {
    const { kept } = await keep([{ kind: 'delete', family: 'inet', table: 'hopdeck_geoip' }]);
    expect(kept.persisted).toMatchObject({ removed: [file], ...(directory ? {} : { written: [main] }) });
    expect(await sh('test -e "$1" && echo there || echo gone', file)).toBe('gone\n');
    expect(await sh('cat "$1"', main)).not.toContain('hopdeck-geoip');
    await reload();
    expect(await readTable(root.access, 'inet', 'hopdeck_geoip')).toBeUndefined();
  });
});
