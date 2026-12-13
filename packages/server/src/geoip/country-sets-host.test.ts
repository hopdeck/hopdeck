// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { COUNTRY_SETS_FILE, countrySetBlock, emptyGeoConfig, platform, tableText, type CountryRanges } from '@hopdeck/core';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Deployments, type PrepareOptions } from '../firewall/deploy.ts';
import { countrySetsLocation, fileContext, persistChange, persistenceStatus, planPersist, type PersistTarget } from '../firewall/persist.ts';
import { geoTimerStatus, installGeoTimer, removeGeoTimer, runGeoTimer } from './host.ts';
import { hostTarget, testHost } from '../testing/test-host.ts';

const MAIN_CONFIG: Record<string, string> = { debian: '/etc/nftables.conf', alma: '/etc/sysconfig/nftables.conf', alpine: '/etc/nftables.nft' };
const TABLE = 'hopdeck_by_country';

/**
 * Networks nft's auto-merge cannot join; a VM's root loads more than a container's, see geoip-host.test.ts.
 * Half as many as there: nft 1.0.6 (Debian 12) sends the elements of a set declared twice, as at boot, twice.
 */
const SIZE = testHost?.vmid === undefined ? 2_000 : 20_000;
const many = (first: number): CountryRanges => ({
  v4: Array.from({ length: SIZE }, (_, index) => `${first + Math.floor((index * 2) / 65536)}.${Math.floor((index * 2) / 256) % 256}.${(index * 2) % 256}.0/24`),
  v6: ['2001:db8:1::/48'],
});

/** Rules of an ordinary table that name countries: live, in the files, after a reload, refreshed, and gone. */
describe.skipIf(testHost?.platform !== 'linux')('countries in rules on the test host', { timeout: 180_000 }, () => {
  let root: PersistTarget & { deploy: Awaited<ReturnType<typeof hostTarget>> };
  let original: string | undefined;
  let countries: Record<string, CountryRanges> = { VA: many(1), MC: { v4: ['192.0.2.0/24'], v6: ['2001:db8:ffff::/48'] } };
  const systemd = testHost?.init === 'systemd';
  const main = MAIN_CONFIG[testHost?.system.replace(/\d+$/, '') ?? ''] ?? '';
  const directory = main === '/etc/nftables.nft';
  const deployments = new Deployments({
    seconds: 60,
    countries: async () => ({ source: 'dbip', fetchedAt: '2026-12-13T00:00:00Z', version: '2026-12', countries }),
    fileContext: (_target, family, name, shown) => fileContext(root, family, name, shown),
    planPersist: (_target, inputs) => planPersist(root, inputs),
    afterConfirm: (_view, _target, persist) => persistChange(root, persist.inputs, persist.basis!, persist.choices),
  });
  const sh = async (script: string, ...args: string[]) => (await root.executor.exec(['sh', '-c', script, 'sh', ...args])).stdout;
  const reload = async () => {
    // systemd refuses a unit restarted more than five times in ten seconds, as these tests do.
    const done = await root.executor.exec(systemd ? ['sh', '-c', 'systemctl reset-failed nftables.service; systemctl restart nftables.service'] : ['rc-service', 'nftables', 'restart']);
    if (done.exitCode !== 0) throw new Error(`the firewall service did not start: ${done.stderr}`);
  };
  const definition = (sets: string[], rules: string[]) =>
    [
      `table inet ${TABLE} {`,
      '\tcomment "managed by hopdeck"',
      ...sets.flatMap((name) => [...countrySetBlock(name).lines, '']),
      '\tchain input {',
      '\t\ttype filter hook input priority filter + 5; policy accept;',
      ...rules.map((rule) => `\t\t${rule}`),
      '\t}',
      '}',
      '',
    ].join('\n');
  const keep = async (text: string, options?: PrepareOptions) => {
    const planned = await deployments.prepare(root.deploy, [{ kind: 'replace', family: 'inet', table: TABLE, definition: text }], options);
    expect(planned.validation).toEqual({ ok: true, message: '' });
    expect((await deployments.apply(planned.id, root.deploy)).state).toBe('awaiting-confirmation');
    return { planned, kept: await deployments.confirm(planned.id, root.deploy) };
  };
  const held = async (name: string) => Number(await sh(`nft -j list set inet ${TABLE} "$1" | grep -oE '"(prefix|range)"' | wc -l`, name));
  const saved = async () => (await persistenceStatus(root)).tables.find((table) => table.name === TABLE)?.state;

  beforeAll(async () => {
    const deploy = await hostTarget('root', await mkdtemp(`${tmpdir()}/hopdeck-country-sets-`));
    root = { kind: 'ssh', executor: deploy.executor, access: deploy.access, facts: deploy.facts, deploy };
    original = await sh('cat "$1"', main);
  });

  afterAll(async () => {
    if (original !== undefined) await sh('printf "%s" "$2" > "$1"', main, original);
    await sh(`rm -f "$1" /etc/nftables.d/*${TABLE}*; rm -rf /var/lib/hopdeck/firewall/backups; nft delete table inet ${TABLE} 2>/dev/null`, COUNTRY_SETS_FILE);
    await reload().catch(() => undefined);
  });

  it('puts the networks into a file of their own, the table declaring the set only, and loads both at boot', async () => {
    const { planned, kept } = await keep(definition(['geo_va_v4'], ['ip saddr @geo_va_v4 tcp dport 2222 drop', 'tcp dport 2222 accept']));
    expect(planned.countrySets?.sets).toEqual([{ family: 'inet', table: TABLE, name: 'geo_va_v4' }]);
    expect(planned.persist?.countrySets).toMatchObject({ file: COUNTRY_SETS_FILE, how: 'write', include: { file: main } });
    expect(kept.persisted?.problem).toBeUndefined();
    expect(kept.persisted?.written).toContain(COUNTRY_SETS_FILE);
    expect(await held('geo_va_v4')).toBe(SIZE);

    const files = await sh('cat "$1" /etc/nftables.d/* 2>/dev/null', main);
    expect(files).toContain('set geo_va_v4 {');
    expect(files).not.toContain('1.0.2.0/24');
    expect(await sh('tail -n 1 "$1"', main)).toBe(`include "${COUNTRY_SETS_FILE}"\n`);
    expect(await saved()).toBe('saved');

    await reload();
    expect(await held('geo_va_v4')).toBe(SIZE);
    const live = tableText(await sh('nft list ruleset'), 'inet', TABLE)!;
    expect(live).toContain('ip saddr @geo_va_v4 tcp dport 2222 drop');
    expect(live.match(/chain input/g)).toHaveLength(1);
    expect(await saved()).toBe('saved');
  });

  it('adds a country to the rules in place, the others keeping their handles', async () => {
    const handle = async () => /tcp dport 2222 accept # handle (\d+)/.exec(await sh(`nft -a list table inet ${TABLE}`))?.[1];
    const before = await handle();
    const { planned, kept } = await keep(
      definition(['geo_va_v4', 'geo_mc_v6'], ['ip saddr @geo_va_v4 tcp dport 2222 drop', 'ip6 saddr @geo_mc_v6 tcp dport 2222 drop', 'tcp dport 2222 accept']),
    );
    expect(planned.tables[0]!.inPlace).toEqual({ added: 1, removed: 0, replaced: 0, countrySets: 1 });
    expect(kept.persisted?.problem).toBeUndefined();
    expect(await handle()).toBe(before);
    expect(await held('geo_mc_v6')).toBe(1);
    await reload();
    expect(await held('geo_mc_v6')).toBe(1);
    expect(await held('geo_va_v4')).toBe(SIZE);
  });

  it('refreshes the networks alone: one file written, no copies kept of it', async () => {
    countries = { ...countries, VA: many(60) };
    const files = `cat "$1" /etc/nftables.d/* 2>/dev/null | md5sum; ls /var/lib/hopdeck/firewall/backups 2>/dev/null`;
    const before = await sh(files, main);
    const { planned, kept } = await keep(
      definition(['geo_va_v4', 'geo_mc_v6'], ['ip saddr @geo_va_v4 tcp dport 2222 drop', 'ip6 saddr @geo_mc_v6 tcp dport 2222 drop', 'tcp dport 2222 accept']),
      { refreshCountries: true, unrecorded: true },
    );
    expect(planned.tables[0]!.inPlace).toEqual({ added: 0, removed: 0, replaced: 0, countrySets: 1 });
    expect(kept.persisted).toMatchObject({ written: [COUNTRY_SETS_FILE], removed: [] });
    expect(await sh(files, main)).toBe(before);
    await reload();
    expect(await sh(`nft list set inet ${TABLE} geo_va_v4`)).toContain('60.0.2.0/24');
    expect(await held('geo_va_v4')).toBe(SIZE);
  });

  // The host fetches the data itself: a VM, which reaches the internet, or HOPDECK_TEST_NETWORK=1.
  it.skipIf(testHost?.vmid === undefined && process.env['HOPDECK_TEST_NETWORK'] !== '1')('is refreshed by the timer on the host, the file for boot with it', async () => {
    const timer = { ...root.deploy, executor: root.executor, access: root.access, platform: platform(root.facts.platform), systemd: root.facts.systemd };
    const sets = (await countrySetsLocation(root))!;
    expect(sets).toEqual({
      file: COUNTRY_SETS_FILE,
      main,
      sets: [
        { family: 'inet', table: TABLE, name: 'geo_va_v4' },
        { family: 'inet', table: TABLE, name: 'geo_mc_v6' },
      ],
    });
    await installGeoTimer(timer, { ...emptyGeoConfig(), source: 'dbip', refresh: 'host' }, { main: sets.main, countrySets: sets });
    let status = await runGeoTimer(timer);
    for (let wait = 0; wait < 60 && status.last?.result !== 'ok' && status.last?.result !== 'error'; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      status = await geoTimerStatus(timer);
    }
    expect(status.last).toMatchObject({ result: 'ok', source: 'dbip' });
    const live = await sh(`nft list set inet ${TABLE} geo_va_v4`);
    expect(live).not.toContain('60.0.2.0/24');
    expect(live).toMatch(/elements = \{/);
    expect(await saved()).toBe('saved');
    await reload();
    expect(await sh(`nft list set inet ${TABLE} geo_va_v4`)).toBe(live);
    await removeGeoTimer(timer);
  });

  it('takes the sets, their file and its include out with the last rule that names them', async () => {
    const { kept } = await keep(definition([], ['tcp dport 2222 accept']));
    expect(kept.persisted).toMatchObject({ removed: [COUNTRY_SETS_FILE] });
    expect(kept.persisted?.problem).toBeUndefined();
    expect(await sh('test -e "$1" && echo there || echo gone', COUNTRY_SETS_FILE)).toBe('gone\n');
    expect(await sh('cat "$1"', main)).not.toContain(COUNTRY_SETS_FILE);
    await reload();
    expect(await sh(`nft list table inet ${TABLE}`)).not.toContain('geo_');
    expect(await saved()).toBe('saved');
  });
});
