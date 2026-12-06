// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { emptyGeoConfig, newGeoPolicy, type GeoDataset, type GeoIpConfig, type GeoSource } from '@hopdeck/core';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostManager } from '../hosts/manager.ts';
import { Sandbox } from '../hosts/sandbox.ts';
import { GeoData } from './data.ts';

const USERNS = spawnSync('unshare', ['--user', '--map-root-user', '--net', 'true']).status === 0;

/** Data whose release the test moves on, as the registries' does day by day. */
class Releases extends GeoData {
  version = '2026-12-01';
  ranges = ['192.0.2.0/24'];

  constructor(directory: string) {
    super({ directory, fetch: (() => Promise.reject(new Error('no network in this test'))) as typeof fetch });
  }

  override async dataset(source: GeoSource): Promise<GeoDataset> {
    return { source, fetchedAt: new Date().toISOString(), version: this.version, countries: { XA: { v4: [...this.ranges], v6: [] } } };
  }

  override fresh(source: GeoSource): Promise<GeoDataset> {
    return this.dataset(source);
  }
}

describe.skipIf(!USERNS)('GeoIP refreshed by the panel', { timeout: 60_000 }, () => {
  let configDir: string;
  let sandbox: Sandbox;
  let hosts: HostManager;
  let data: Releases;
  const config: GeoIpConfig = { ...emptyGeoConfig(), refresh: 'panel', policies: [{ ...newGeoPolicy('p1'), name: 'No XA', countries: ['XA'] }] };
  const set = async () => (await sandbox.executor.exec(['/usr/sbin/nft', 'list', 'set', 'inet', 'hopdeck_geoip', 'p1_v4'])).stdout;

  beforeAll(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'hopdeck-geoip-auto-'));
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

  it('applies the first release through the review, and notes it with the policies', async () => {
    const plan = (await hosts.planGeo('sandbox', config))!;
    expect(plan.deployment?.state).toBe('planned');
    await hosts.deployment(plan.deployment!.id, 'apply');
    expect((await hosts.deployment(plan.deployment!.id, 'confirm'))?.state).toBe('confirmed');
    const state = (await hosts.geoState('sandbox'))!;
    expect(state).toMatchObject({ tablePresent: true, config: { refresh: 'panel', applied: { source: 'rir', version: '2026-12-01' } } });
    expect(await set()).toContain('192.0.2.0/24');
  });

  it('applies a newer release by itself, kept without asking', async () => {
    data.version = '2026-12-02';
    data.ranges = ['192.0.2.0/24', '198.51.100.0/24'];
    const state = (await hosts.refreshGeoNow('sandbox'))!;
    expect(state.auto).toMatchObject({ result: 'ok', detail: 'applied release 2026-12-02', version: '2026-12-02' });
    expect(state.config.applied?.version).toBe('2026-12-02');
    expect(await set()).toContain('198.51.100.0/24');
    // Nothing newer: nothing to do.
    expect((await hosts.refreshGeoNow('sandbox'))!.auto).toMatchObject({ result: 'ok', detail: 'the table is made from the latest release' });
  });

  it('leaves hosts alone that refresh by hand', async () => {
    await hosts.planGeo('sandbox', { ...config, refresh: 'manual' });
    data.version = '2026-12-03';
    data.ranges = ['203.0.113.0/24'];
    await hosts.refreshGeoNow('sandbox');
    expect(await set()).not.toContain('203.0.113.0/24');
  });
});
