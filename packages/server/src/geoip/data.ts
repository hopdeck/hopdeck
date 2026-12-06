// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { countsOf, dbipFile, GEO_SOURCES, mergedCountries, readDbIp, readRirStats, RIR_FILES, type GeoDataset, type GeoSource, type GeoSourceStatus } from '@hopdeck/core';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export interface GeoDataOptions {
  /** Where the panel keeps what it fetched, e.g. ~/.config/hopdeck/geoip. */
  directory: string;
  /** Replaces the network, for tests. */
  fetch?: typeof fetch;
  now?: () => Date;
}

/**
 * The countries' address ranges, fetched by the panel, never by the hosts:
 * from the five registries' statistics (each checked against its .md5), or
 * from DB-IP's monthly file. Kept on disk, so a restart does not fetch again.
 */
export class GeoData {
  readonly #directory: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #loaded = new Map<GeoSource, GeoDataset>();
  readonly #errors = new Map<GeoSource, string>();
  /** A fetch under way, which others wait for instead of fetching again. */
  readonly #fetching = new Map<GeoSource, Promise<GeoDataset>>();

  constructor(options: GeoDataOptions) {
    this.#directory = options.directory;
    this.#fetch = options.fetch ?? fetch;
    // Node tries IPv6 and IPv4 for 250 ms each by default: too short for a registry a continent away
    // (AFRINIC takes 300 ms) where IPv6 does not reach.
    if (options.fetch === undefined) setDefaultAutoSelectFamilyAttemptTimeout(Math.max(getDefaultAutoSelectFamilyAttemptTimeout(), 3000));
    this.#now = options.now ?? (() => new Date());
  }

  async status(): Promise<GeoSourceStatus[]> {
    const statuses: GeoSourceStatus[] = [];
    for (const source of GEO_SOURCES) {
      const dataset = await this.#cached(source);
      const error = this.#errors.get(source);
      statuses.push({
        source,
        ...(dataset !== undefined && { fetchedAt: dataset.fetchedAt, version: dataset.version, countries: countsOf(dataset) }),
        ...(error !== undefined && { error }),
      });
    }
    return statuses;
  }

  /** The data of a source: as kept, or fetched now if there is none yet. */
  async dataset(source: GeoSource): Promise<GeoDataset> {
    return (await this.#cached(source)) ?? this.refresh(source);
  }

  /**
   * The data of a source, fetched again when it is older than `maxAgeMs`;
   * if that fails, what was kept serves, while there is any.
   */
  async fresh(source: GeoSource, maxAgeMs: number): Promise<GeoDataset> {
    const cached = await this.#cached(source);
    if (cached !== undefined && this.#now().getTime() - Date.parse(cached.fetchedAt) < maxAgeMs) return cached;
    try {
      return await this.refresh(source);
    } catch (error) {
      if (cached !== undefined) return cached;
      throw error;
    }
  }

  /** Fetches a source again; what was kept stays if that fails. */
  refresh(source: GeoSource): Promise<GeoDataset> {
    const running = this.#fetching.get(source);
    if (running !== undefined) return running;
    const task = (async () => {
      try {
        const dataset = source === 'rir' ? await this.#fetchRir() : await this.#fetchDbIp();
        await mkdir(this.#directory, { recursive: true, mode: 0o700 });
        const file = this.#file(source);
        await writeFile(`${file}.new`, JSON.stringify(dataset), { mode: 0o600 });
        await rename(`${file}.new`, file);
        this.#loaded.set(source, dataset);
        this.#errors.delete(source);
        return dataset;
      } catch (error) {
        this.#errors.set(source, error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        this.#fetching.delete(source);
      }
    })();
    this.#fetching.set(source, task);
    return task;
  }

  async #cached(source: GeoSource): Promise<GeoDataset | undefined> {
    const loaded = this.#loaded.get(source);
    if (loaded !== undefined) return loaded;
    try {
      const dataset = JSON.parse(await readFile(this.#file(source), 'utf8')) as GeoDataset;
      this.#loaded.set(source, dataset);
      return dataset;
    } catch {
      return undefined;
    }
  }

  #file(source: GeoSource): string {
    return join(this.#directory, `${source}.json`);
  }

  async #fetchRir(): Promise<GeoDataset> {
    let collected: Parameters<typeof mergedCountries>[0] = new Map();
    let newest = '';
    for (const url of RIR_FILES) {
      const body = await this.#get(url);
      const sum = (await this.#get(`${url}.md5`)).toString('utf8');
      // "MD5 (delegated-ripencc-extended-latest) = 974fff...", or as md5sum writes it (ARIN): "3c26...  delegated-arin-extended-20261204".
      const expected = /(?:^|[\s=])([0-9a-f]{32})(?:\s|$)/i.exec(sum.trim())?.[1]?.toLowerCase();
      const actual = createHash('md5').update(body).digest('hex');
      if (expected === undefined) throw new Error(`${url}.md5 holds no MD5 sum: ${sum.slice(0, 120)}`);
      if (expected !== actual) throw new Error(`${url} does not match its .md5 (${actual} instead of ${expected}); it may have changed while it was fetched`);
      const read = readRirStats(body.toString('utf8'), collected);
      collected = read.countries;
      if (read.newest > newest) newest = read.newest;
    }
    const version = newest === '' ? '' : `${newest.slice(0, 4)}-${newest.slice(4, 6)}-${newest.slice(6, 8)}`;
    return { source: 'rir', fetchedAt: this.#now().toISOString(), version, countries: mergedCountries(collected) };
  }

  /** DB-IP's file of this month, or of the month before while this month's is not out yet. */
  async #fetchDbIp(): Promise<GeoDataset> {
    const now = this.#now();
    const months = [0, 1].map((back) => {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
      return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    });
    let missing = '';
    for (const month of months) {
      const response = await this.#fetch(dbipFile(month), { signal: AbortSignal.timeout(120_000) });
      if (response.status === 404) {
        missing = `${dbipFile(month)}: 404`;
        continue;
      }
      if (!response.ok) throw new Error(`${dbipFile(month)}: HTTP ${response.status} ${response.statusText}`);
      const text = gunzipSync(Buffer.from(await response.arrayBuffer())).toString('utf8');
      return { source: 'dbip', fetchedAt: now.toISOString(), version: month, countries: mergedCountries(readDbIp(text)) };
    }
    throw new Error(`DB-IP has no file for ${months.join(' or ')}: ${missing}`);
  }

  async #get(url: string): Promise<Buffer> {
    const response = await this.#fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${response.statusText}`);
    return Buffer.from(await response.arrayBuffer());
  }
}
