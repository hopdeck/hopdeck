// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GeoData } from './data.ts';

const md5 = (text: string) => createHash('md5').update(text).digest('hex');

/** A network of fixed files: url -> body; anything else is a 404. */
function network(files: Record<string, string | Buffer>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const body = files[url];
    return body === undefined ? new Response('not here', { status: 404, statusText: 'Not Found' }) : new Response(body);
  }) as typeof fetch;
}

/** Each registry's file, all but RIPE's empty, and their sums. */
function registries(ripe: string, sum = md5(ripe)): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of ['afrinic', 'apnic', 'arin', 'lacnic', 'ripencc']) {
    const host = name === 'ripencc' ? 'ftp.ripe.net/pub/stats/ripencc' : name === 'apnic' ? 'ftp.apnic.net/stats/apnic' : `ftp.${name}.net/pub/stats/${name}`;
    const url = `https://${host}/delegated-${name}-extended-latest`;
    const body = name === 'ripencc' ? ripe : `2|${name}|1|0|19700101|20261201|+0000\n`;
    files[url] = body;
    files[`${url}.md5`] = `MD5 (delegated-${name}-extended-latest) = ${name === 'ripencc' ? sum : md5(body)}\n`;
  }
  return files;
}

const RIPE = 'ripencc|PL|ipv4|2.56.68.0|1024|20261204|allocated|x\nripencc|DE|ipv6|2a02::|16|20261203|allocated|y\n';

describe('GeoData', () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'hopdeck-geo-'));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('fetches the registries, checks their sums, and keeps what it fetched', async () => {
    const data = new GeoData({ directory, fetch: network(registries(RIPE)), now: () => new Date('2026-12-05T10:00:00Z') });
    expect(await data.dataset('rir')).toMatchObject({ source: 'rir', version: '2026-12-04', countries: { PL: { v4: ['2.56.68.0/22'], v6: [] }, DE: { v4: [], v6: ['2a02::/16'] } } });
    // Another panel, without the network: what was kept is enough.
    const offline = new GeoData({ directory, fetch: network({}) });
    expect((await offline.status()).find((status) => status.source === 'rir')).toMatchObject({ version: '2026-12-04', countries: { PL: { v4: 1, v6: 0 } } });
  });

  it('refuses a file that does not match its sum, and keeps the data it had', async () => {
    const data = new GeoData({ directory, fetch: network(registries(RIPE, '0'.repeat(32))) });
    await expect(data.refresh('rir')).rejects.toThrow(/does not match its \.md5/);
    const status = (await data.status()).find((entry) => entry.source === 'rir');
    expect(status).toMatchObject({ version: '2026-12-04', error: expect.stringContaining('does not match') });
  });

  it('takes DB-IP’s file of the month before while this month’s is not out', async () => {
    const csv = gzipSync('1.0.0.0,1.0.0.255,AU\n0.0.0.0,0.255.255.255,ZZ\n');
    const data = new GeoData({ directory, fetch: network({ 'https://download.db-ip.com/free/dbip-country-lite-2026-11.csv.gz': csv }), now: () => new Date('2026-12-01T00:10:00Z') });
    expect(await data.dataset('dbip')).toMatchObject({ version: '2026-11', countries: { AU: { v4: ['1.0.0.0/24'], v6: [] } } });
    const none = new GeoData({ directory: join(directory, 'empty'), fetch: network({}) });
    await expect(none.dataset('dbip')).rejects.toThrow(/DB-IP has no file for 2026-\d\d or/);
  });
});

// Fetches the real files, about 50 MB: HOPDECK_TEST_NETWORK=1.
describe.skipIf(process.env['HOPDECK_TEST_NETWORK'] !== '1')('GeoData from the real sources', { timeout: 300_000 }, () => {
  it.each(['rir', 'dbip'] as const)('fetches %s, with Poland and Germany in it', async (source) => {
    const directory = await mkdtemp(join(tmpdir(), 'hopdeck-geo-net-'));
    try {
      const started = Date.now();
      const dataset = await new GeoData({ directory }).dataset(source);
      const ranges = Object.values(dataset.countries).reduce((sum, country) => sum + country.v4.length + country.v6.length, 0);
      console.log(`${source}: ${dataset.version}, ${Object.keys(dataset.countries).length} countries, ${ranges} ranges, PL ${dataset.countries['PL']!.v4.length}+${dataset.countries['PL']!.v6.length}, ${Date.now() - started} ms`);
      expect(dataset.countries['PL']!.v4.length).toBeGreaterThan(100);
      expect(dataset.countries['DE']!.v6.length).toBeGreaterThan(100);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
