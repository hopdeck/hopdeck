// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { emptyGeoConfig, GEOIP_SECTION_PREFIX, geoSetFileOf, geoUciChanges, newGeoPolicy, type CountryRanges, type GeoIpConfig } from '@hopdeck/core';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DeployTarget } from '../firewall/deploy.ts';
import { readConfig, UciPlans } from '../openwrt/uci-plans.ts';
import { hostTarget, testHost } from '../testing/test-host.ts';

/** As in geoip-host.test.ts: what nft in a container takes in one transaction, and a large country on a VM. */
const SIZE = testHost?.vmid === undefined ? 4_000 : 20_000;

function bigCountry(): CountryRanges {
  const v4 = Array.from({ length: SIZE }, (_, index) => `${1 + Math.floor((index * 2) / 65536)}.${Math.floor((index * 2) / 256) % 256}.${(index * 2) % 256}.0/24`);
  const v6 = Array.from({ length: SIZE / 10 }, (_, index) => `2001:db8:${(index * 2).toString(16)}::/48`);
  return { v4, v6 };
}

describe.skipIf(testHost?.platform !== 'openwrt')('GeoIP on OpenWrt, through fw4', { timeout: 180_000 }, () => {
  let router: DeployTarget;
  const plans = new UciPlans({ seconds: 30 });
  const countries: Record<string, CountryRanges> = { XA: bigCountry(), XB: { v4: ['192.0.2.0/24'], v6: ['2001:db8:ffff::/48'] } };
  const geo: GeoIpConfig = {
    ...emptyGeoConfig(),
    policies: [
      { ...newGeoPolicy('p1'), name: 'No XA', countries: ['XA'] },
      { ...newGeoPolicy('p2'), name: 'SSH from XB', kind: 'allow', countries: ['XB'], hooks: ['input'], ports: { protocols: ['tcp'], ports: '2222' } },
    ],
  };
  const sh = async (script: string, ...args: string[]) => {
    const result = await router.executor.exec(['sh', '-c', script, 'sh', ...args]);
    return `${result.stdout}${result.stderr}`.trim();
  };
  /** The sets' current files, as the manager reads them. */
  const currentFiles = async () => {
    const files = new Map<string, string>();
    for (const section of (await readConfig(router, 'firewall', undefined)).sections) {
      const path = geoSetFileOf(section.options['name']);
      if (section.name.startsWith(GEOIP_SECTION_PREFIX) && path !== undefined) files.set(path, (await router.executor.exec(['cat', path])).stdout);
    }
    return files;
  };
  const plan = async (config: GeoIpConfig, data: Record<string, CountryRanges>) => {
    const firewall = await readConfig(router, 'firewall', undefined);
    const { changes, files } = geoUciChanges(firewall, config, data, await currentFiles());
    const planned = await plans.prepare(router, 'firewall', changes, { files });
    expect(planned.validation).toEqual({ ok: true, message: '' });
    const applied = await plans.apply(planned.id, router);
    applying.push(applied.id);
    expect(applied.state, JSON.stringify(applied.outcome)).toBe('awaiting-confirmation');
    return applied;
  };
  const geoSets = async () => (await sh(`nft -t list sets inet | awk '$1 == "set" && $2 ~ /^geo_/ { print $2 }'`)).split('\n').filter((line) => line !== '').sort();
  const geoFiles = async () => (await sh('ls /etc/hopdeck/fw4/ 2>/dev/null | grep "^geo_" ; true')).split('\n').filter((line) => line !== '');

  // A change left waiting would keep rpcd from applying any other, the other tests' too.
  const applying: string[] = [];
  afterEach(async () => {
    for (const id of applying.splice(0)) if (plans.get(id)?.state === 'awaiting-confirmation') await plans.rollback(id, router);
  });

  beforeAll(async () => {
    router = await hostTarget('root', await mkdtemp(`${tmpdir()}/hopdeck-geoip-openwrt-`));
  });

  afterAll(async () => {
    const left = await readConfig(router, 'firewall', undefined);
    if (!left.sections.some((section) => section.name.startsWith(GEOIP_SECTION_PREFIX))) return;
    const removed = await plan({ ...geo, policies: [] }, countries);
    await plans.confirm(removed.id, router);
  });

  it('loads each set from its file, and its rules drop first in the zone', async () => {
    const applied = await plan(geo, countries);
    // The review counts the set's networks rather than listing them.
    expect(applied.ruleset?.after).toContain(`… ${SIZE} elements …`);
    expect((await plans.confirm(applied.id, router)).state).toBe('confirmed');

    const count = () => sh("nft -j list set inet fw4 geo_p1_v4_1 | grep -o '\"prefix\"' | wc -l").then(Number);
    expect(await count()).toBe(SIZE);
    // A restart makes fw4's table anew, its sets empty: the loader, which fw4 runs, fills them again.
    expect(await sh('fw4 restart >/dev/null 2>&1; echo $?')).toBe('0');
    expect(await count()).toBe(SIZE);
    // The local networks and loopback are let in by "only from".
    expect(await sh('nft list set inet fw4 geo_p2_v4_1')).toMatch(/192\.0\.2\.0\/24.*192\.168\.0\.0\/16|192\.168\.0\.0\/16.*192\.0\.2\.0\/24/s);
    const input = await sh('nft list chain inet fw4 input_wan');
    const first = input.split('\n').find((line) => line.includes('@geo_') || line.includes('accept') || line.includes('jump'));
    expect(first).toContain('ip saddr @geo_p1_v4_1');
    expect(input).toMatch(/tcp dport 2222 ip saddr != @geo_p2_v4_1 .*drop/);
    expect(await sh('nft list chain inet fw4 forward_wan')).toContain('ip6 saddr @geo_p1_v6_1');
    expect((await geoFiles()).sort()).toEqual(['geo_p1_v4.1.txt', 'geo_p1_v6.1.txt', 'geo_p2_v4.1.txt', 'geo_p2_v6.1.txt']);
  });

  it('writes a newer release to the next file, which a rollback takes away again', async () => {
    const newer = { ...countries, XB: { v4: ['192.0.2.0/24', '198.51.100.0/24'], v6: countries['XB']!.v6 } };
    const applied = await plan(geo, newer);
    expect(await sh('uci get firewall.hopdeck_geo_p2_v4.name')).toBe('geo_p2_v4_2');
    expect(await sh('nft list set inet fw4 geo_p2_v4_2')).toContain('198.51.100.0/24');
    expect((await plans.rollback(applied.id, router)).state).toBe('rolled-back');
    expect(await sh('uci get firewall.hopdeck_geo_p2_v4.name')).toBe('geo_p2_v4_1');
    expect(await sh('nft list set inet fw4 geo_p2_v4_1')).not.toContain('198.51.100.0/24');
    expect(await geoFiles()).not.toContain('geo_p2_v4.2.txt');
    // fw4 leaves the set of the rolled-back version; hopdeck removes it.
    expect(await geoSets()).not.toContain('geo_p2_v4_2');

    // Kept, the file before goes.
    const kept = await plan(geo, newer);
    await plans.confirm(kept.id, router);
    expect((await geoFiles()).sort()).toEqual(['geo_p1_v4.1.txt', 'geo_p1_v6.1.txt', 'geo_p2_v4.2.txt', 'geo_p2_v6.1.txt']);
    expect(await geoSets()).toEqual(['geo_p1_v4_1', 'geo_p1_v6_1', 'geo_p2_v4_2', 'geo_p2_v6_1']);
  });

  it('removes the sections and their files when no policy is left', async () => {
    const applied = await plan({ ...geo, policies: [] }, countries);
    await plans.confirm(applied.id, router);
    expect(await geoFiles()).toEqual([]);
    expect(await sh('ls /etc/hopdeck/fw4/geo-load.sh 2>&1')).toContain('No such file');
    expect(await sh('nft list chain inet fw4 input_wan')).not.toContain('@geo_');
    expect(await geoSets()).toEqual([]);
  });
});
