// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { COUNTRY_SET_COMMENT, emptyGeoConfig, type GeoDataset, type GeoSource } from '@hopdeck/core';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostManager } from '../hosts/manager.ts';
import { Sandbox } from '../hosts/sandbox.ts';
import { GeoData } from './data.ts';

const USERNS = spawnSync('unshare', ['--user', '--map-root-user', '--net', 'true']).status === 0;

class Releases extends GeoData {
  version = '2026-12-01';
  ranges = ['192.0.2.0/24'];
  asked = 0;

  constructor(directory: string) {
    super({ directory, fetch: (() => Promise.reject(new Error('no network in this test'))) as typeof fetch });
  }

  override async dataset(source: GeoSource): Promise<GeoDataset> {
    this.asked++;
    return { source, fetchedAt: new Date().toISOString(), version: this.version, countries: { XA: { v4: [...this.ranges], v6: [] }, XB: { v4: ['203.0.113.0/24'], v6: ['2001:db8::/32'] } } };
  }

  override fresh(source: GeoSource): Promise<GeoDataset> {
    return this.dataset(source);
  }
}

const set = (name: string, type = 'ipv4_addr') => `\tset ${name} {\n\t\ttype ${type}\n\t\tflags interval\n\t\tauto-merge\n\t\tcomment "${COUNTRY_SET_COMMENT}"\n\t}\n\n`;
const table = (sets: string, rules: string[]) => `table inet web {\n${sets}\tchain input {\n\t\ttype filter hook input priority filter; policy accept;\n${rules.map((rule) => `\t\t${rule}\n`).join('')}\t}\n}\n`;

/** Rules of the user's own tables that match by country: their sets, filled, kept and refreshed. */
describe.skipIf(!USERNS)('countries in rules', { timeout: 60_000 }, () => {
  let configDir: string;
  let sandbox: Sandbox;
  let hosts: HostManager;
  let data: Releases;
  const nft = async (...args: string[]) => (await sandbox.executor.exec(['/usr/sbin/nft', ...args])).stdout;
  const change = async (definition: string) => {
    const plan = (await hosts.prepareDeployment('sandbox', [{ kind: 'replace', family: 'inet', table: 'web', definition }]))!;
    expect(plan.validation).toMatchObject({ ok: true });
    await hosts.deployment(plan.id, 'apply');
    expect((await hosts.deployment(plan.id, 'confirm'))?.state).toBe('confirmed');
    return plan;
  };

  beforeAll(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'hopdeck-country-sets-'));
    sandbox = await Sandbox.start();
    data = new Releases(join(configDir, 'geoip'));
    hosts = await HostManager.open({ configDir, controlDir: configDir, sandbox: { executor: sandbox.executor, directory: sandbox.directory }, rollbackSeconds: 5, geoData: data });
    await hosts.connect('sandbox');
  });

  afterAll(async () => {
    await hosts?.close();
    await sandbox?.dispose();
    await rm(configDir, { recursive: true, force: true });
  });

  it('fills the set a rule names, and notes the release', async () => {
    const plan = await change(table(set('geo_xa_v4'), ['ip saddr @geo_xa_v4 counter packets 0 bytes 0 drop']));
    expect(plan.countrySets).toEqual({ source: 'rir', version: '2026-12-01', sets: [{ family: 'inet', table: 'web', name: 'geo_xa_v4' }] });
    expect(await nft('list', 'set', 'inet', 'web', 'geo_xa_v4')).toContain('192.0.2.0/24');
    expect((await hosts.geoState('sandbox'))!.countrySets).toEqual([
      { family: 'inet', table: 'web', name: 'geo_xa_v4', countries: ['XA'], networks: 1, editable: true, source: 'rir', release: '2026-12-01' },
    ]);
  });

  it('keeps the networks of a set that stays, and changes the rest in place', async () => {
    data.version = '2026-12-02';
    data.ranges = ['192.0.2.0/24', '198.51.100.0/24'];
    const asked = data.asked;
    const ssh = await change(table(set('geo_xa_v4'), ['ip saddr @geo_xa_v4 counter packets 0 bytes 0 drop', 'tcp dport 22 accept']));
    expect(ssh.tables[0]!.inPlace).toEqual({ added: 1, removed: 0, replaced: 0 });
    expect(data.asked).toBe(asked);
    const more = await change(table(set('geo_xa_v4') + set('geo_xb_v6', 'ipv6_addr'), ['ip saddr @geo_xa_v4 counter packets 0 bytes 0 drop', 'ip6 saddr @geo_xb_v6 counter packets 0 bytes 0 drop', 'tcp dport 22 accept']));
    expect(more.tables[0]!.inPlace).toEqual({ added: 1, removed: 0, replaced: 0, countrySets: 1 });
    expect(await nft('list', 'set', 'inet', 'web', 'geo_xa_v4')).not.toContain('198.51.100.0');
    expect((await hosts.geoState('sandbox'))!.countrySets).toMatchObject([{ name: 'geo_xa_v4', release: '2026-12-01' }, { name: 'geo_xb_v6', release: '2026-12-02', networks: 1 }]);
  });

  it('applies a newer release when asked, with no policy of its own, leaving the rules and the history alone', async () => {
    const versions = (await hosts.history('sandbox'))!.versions.length;
    const rules = await nft('-a', 'list', 'chain', 'inet', 'web', 'input');
    const plan = (await hosts.planGeo('sandbox', emptyGeoConfig()))!;
    expect(plan.deployment).toMatchObject({ state: 'planned', tables: [{ name: 'web', inPlace: { added: 0, removed: 0, replaced: 0, countrySets: 1 } }] });
    await hosts.deployment(plan.deployment!.id, 'apply');
    expect((await hosts.deployment(plan.deployment!.id, 'confirm'))?.state).toBe('confirmed');
    expect(await nft('list', 'set', 'inet', 'web', 'geo_xa_v4')).toContain('198.51.100.0/24');
    expect(await nft('-a', 'list', 'chain', 'inet', 'web', 'input')).toBe(rules);
    expect((await hosts.history('sandbox'))!.versions.length).toBe(versions);
    expect((await hosts.geoState('sandbox'))!.countrySets!.map((each) => each.release)).toEqual(['2026-12-02', '2026-12-02']);
    expect(await hosts.planGeo('sandbox', emptyGeoConfig())).toEqual({ saved: true });
  });

  it('follows newer releases by itself when the panel refreshes', async () => {
    await hosts.planGeo('sandbox', { ...emptyGeoConfig(), refresh: 'panel' });
    data.version = '2026-12-03';
    data.ranges = ['203.0.113.0/25'];
    expect((await hosts.refreshGeoNow('sandbox'))!.auto).toMatchObject({ result: 'ok', detail: 'applied release 2026-12-03' });
    expect(await nft('list', 'set', 'inet', 'web', 'geo_xa_v4')).toContain('203.0.113.0/25');
    // A release with the same networks: noted, nothing sent.
    data.version = '2026-12-04';
    expect((await hosts.refreshGeoNow('sandbox'))!.auto).toMatchObject({ result: 'ok', detail: 'release 2026-12-04 has the same networks' });
    expect((await hosts.geoState('sandbox'))!.countrySets![0]!.release).toBe('2026-12-04');
  });

  it('deletes the sets with the last rule that names them, and forgets their releases', async () => {
    const plan = await change(table('', ['tcp dport 22 accept']));
    expect(plan.tables[0]!.inPlace).toEqual({ added: 0, removed: 2, replaced: 0, countrySets: 2 });
    expect(await nft('list', 'table', 'inet', 'web')).not.toContain('geo_');
    const state = (await hosts.geoState('sandbox'))!;
    expect(state.countrySets).toBeUndefined();
    expect(state.config.sets).toBeUndefined();
  });

  it('fills the sets again when a history version that names countries is put back', async () => {
    const { versions } = (await hosts.history('sandbox'))!;
    const details = await Promise.all(versions.map(({ id }) => hosts.historyVersion('sandbox', id)));
    const old = details.find((detail) => detail?.tables.some(({ text }) => text.includes('geo_xb_v6')))!;
    const text = old.tables.find(({ name }) => name === 'web')!.text;
    expect(text).not.toContain('elements');
    const plan = await change(text);
    expect(plan.countrySets?.sets).toHaveLength(2);
    expect(await nft('list', 'set', 'inet', 'web', 'geo_xb_v6')).toContain('2001:db8::/32');
    await change(table('', ['tcp dport 22 accept']));
  });

  it('refuses a country the data does not know, and elements changed by hand', async () => {
    await expect(hosts.prepareDeployment('sandbox', [{ kind: 'replace', family: 'inet', table: 'web', definition: table(set('geo_zz_v4'), ['ip saddr @geo_zz_v4 drop']) }])).rejects.toThrow('no country ZZ');
    await change(table(set('geo_xa_v4'), ['ip saddr @geo_xa_v4 drop']));
    await expect(
      hosts.prepareDeployment('sandbox', [{ kind: 'elements', family: 'inet', table: 'web', setKind: 'set', set: 'geo_xa_v4', add: ['192.0.2.1'], remove: [] }]),
    ).rejects.toThrow('change the rules instead');
  });
});
