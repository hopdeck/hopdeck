// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { emptyGeoConfig, GEOIP_UPDATE_SCRIPT, geoUpdateConf, newGeoPolicy, parseGeoUpdateStatus, RIR_FILES, type GeoIpConfig, type GeoUpdatePlace } from '@hopdeck/core';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The host's GeoIP update, run here by sh with curl and nft stood in for:
 * curl serves files from a directory, nft records what it is given.
 */
describe('the GeoIP update script', () => {
  let dir: string;
  const run = (config: GeoIpConfig, place?: GeoUpdatePlace) => {
    writeFileSync(join(dir, 'update.conf'), geoUpdateConf(config, place ?? { file: join(dir, 'geoip.nft'), main: join(dir, 'main.nft') }));
    // HOPDECK_TEST_SHELL=busybox runs it as Alpine would: busybox's sh, awk, sed, paste and the rest.
    const busybox = process.env['HOPDECK_TEST_SHELL'] === 'busybox';
    const result = spawnSync(busybox ? 'busybox' : 'sh', [...(busybox ? ['sh'] : []), join(dir, 'geoip-update'), join(dir, 'update.conf'), join(dir, 'state')], {
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${busybox ? `${join(dir, 'busybox')}:` : ''}${process.env['PATH']}` },
      encoding: 'utf8',
    });
    const loaded = (() => {
      try {
        return readFileSync(join(dir, 'loaded.nft'), 'utf8');
      } catch {
        return '';
      }
    })();
    return { result, loaded, status: parseGeoUpdateStatus(readFileSync(join(dir, 'state', 'status'), 'utf8')) };
  };
  const serve = (name: string, body: string | Buffer) => writeFileSync(join(dir, 'files', name), body);
  const config = (source: 'rir' | 'dbip'): GeoIpConfig => ({ ...emptyGeoConfig(), source, policies: [{ ...newGeoPolicy('p1'), countries: ['PL', 'DE'] }] });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'hopdeck-geoip-script-'));
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'files'));
    mkdirSync(join(dir, 'busybox'));
    if (process.env['HOPDECK_TEST_SHELL'] === 'busybox') {
      for (const applet of ['awk', 'sed', 'paste', 'cut', 'gzip', 'md5sum', 'grep', 'tr', 'head', 'date', 'mktemp', 'wc', 'cat', 'cp', 'mv', 'rm', 'mkdir', 'dirname', 'basename']) {
        writeFileSync(join(dir, 'busybox', applet), `#!/bin/sh\nexec busybox ${applet} "$@"\n`);
        chmodSync(join(dir, 'busybox', applet), 0o755);
      }
    }
    writeFileSync(join(dir, 'geoip-update'), GEOIP_UPDATE_SCRIPT);
    // curl -fsSL --max-time N -o OUT URL: the file named as the URL's last part, or 22 as curl -f fails.
    writeFileSync(
      join(dir, 'bin', 'curl'),
      `#!/bin/sh\nout=; for a in "$@"; do [ "$prev" = -o ] && out=$a; prev=$a; url=$a; done\nf="${join(dir, 'files')}/$(basename "$url")"\n[ -f "$f" ] || exit 22\ncp "$f" "$out"\n`,
    );
    writeFileSync(
      join(dir, 'bin', 'nft'),
      `#!/bin/sh\ncase "$*" in\n"-f -") cat > "${join(dir, 'loaded.nft')}" ;;\n"-s list table"*) echo "table inet hopdeck_geoip { }" ;;\n*" list set "*gone*) exit 1 ;;\n"-t list set "*) exit 0 ;;\n"-s list set "*) echo "$4 $5 $6 as nft lists it" ;;\n"-c -f"*) [ ! -e "${join(dir, 'refuse')}" ] ;;\nesac\n`,
    );
    chmodSync(join(dir, 'bin', 'curl'), 0o755);
    chmodSync(join(dir, 'bin', 'nft'), 0o755);
    // The registries: RIPE with Poland and Germany, the others with none of them.
    for (const url of RIR_FILES) {
      const name = url.split('/').at(-1)!;
      const body = name.includes('ripencc')
        ? 'ripencc|PL|ipv4|2.56.68.0|1024|20261204|allocated|x\nripencc|PL|ipv6|2a01:110::|29|20261203|assigned|x\nripencc|DE|ipv4|5.1.0.0|256|20120101|allocated|y\nripencc|FR|ipv4|5.2.0.0|256|20120101|allocated|z\nripencc||ipv4|5.3.0.0|256||reserved|\n'
        : `2|${name}|1|0|19700101|20261201|+0000\n`;
      serve(name, body);
      serve(`${name}.md5`, `${createHash('md5').update(body).digest('hex')}  ${name}\n`);
    }
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('fetches the registries, checks their sums, and loads each set in one transaction', () => {
    const { result, loaded, status } = run(config('rir'));
    expect(result.stderr).toBe('');
    expect(loaded).toBe(
      'flush set inet hopdeck_geoip p1_v4\nadd element inet hopdeck_geoip p1_v4 {\n2.56.68.0-2.56.71.255,5.1.0.0-5.1.0.255\n}\n' +
        'flush set inet hopdeck_geoip p1_v6\nadd element inet hopdeck_geoip p1_v6 {\n2a01:110::/29\n}\n',
    );
    expect(status).toMatchObject({ source: 'rir', version: '2026-12-04', result: 'ok', detail: '3 ranges' });
    expect(readFileSync(join(dir, 'geoip.nft'), 'utf8')).toBe('table inet hopdeck_geoip { }\n');
  });

  it('refreshes the sets that rules name too, and writes their file, leaving out one gone since', () => {
    const sets = join(dir, 'sets.nft');
    writeFileSync(sets, '# Written by hopdeck: networks.\n# More of it.\ntable ip old {\n}\n');
    const place: GeoUpdatePlace = {
      main: join(dir, 'main.nft'),
      countrySets: {
        file: sets,
        sets: [
          { family: 'inet', table: 'filter', name: 'geo_de_pl_v4' },
          { family: 'ip6', table: 'six', name: 'geo_pl_v6' },
          { family: 'inet', table: 'gone', name: 'geo_fr_v4' },
        ],
      },
    };
    // No policies: GeoIP has no table of its own here.
    const { result, loaded, status } = run({ ...emptyGeoConfig() }, place);
    expect(result.stderr).toBe('');
    expect(loaded).toBe(
      'flush set inet filter geo_de_pl_v4\nadd element inet filter geo_de_pl_v4 {\n2.56.68.0-2.56.71.255,5.1.0.0-5.1.0.255\n}\n' + 'flush set ip6 six geo_pl_v6\nadd element ip6 six geo_pl_v6 {\n2a01:110::/29\n}\n',
    );
    expect(status).toMatchObject({ result: 'ok', detail: '3 ranges' });
    const written = readFileSync(sets, 'utf8');
    expect(written).toBe('# Written by hopdeck: networks.\n# More of it.\ninet filter geo_de_pl_v4 as nft lists it\nip6 six geo_pl_v6 as nft lists it\n');

    // A configuration nft then refuses: the file is put back.
    writeFileSync(join(dir, 'refuse'), '');
    writeFileSync(sets, '# As it was.\n');
    const refused = run({ ...emptyGeoConfig() }, place);
    rmSync(join(dir, 'refuse'));
    expect(refused.status).toMatchObject({ result: 'error', detail: expect.stringContaining('is back as it was') });
    expect(readFileSync(sets, 'utf8')).toBe('# As it was.\n');
  });

  it('refuses a registry file that does not match its sum, and loads nothing', () => {
    rmSync(join(dir, 'loaded.nft'), { force: true });
    const ripe = RIR_FILES.find((url) => url.includes('ripencc'))!.split('/').at(-1)!;
    serve(`${ripe}.md5`, `MD5 (${ripe}) = ${'0'.repeat(32)}\n`);
    const { result, loaded, status } = run(config('rir'));
    expect(result.status).toBe(1);
    expect(loaded).toBe('');
    expect(status).toMatchObject({ result: 'error', detail: expect.stringContaining('does not match its .md5') });
  });

  it('takes DB-IP’s file of this month or the one before, leaving out ZZ', () => {
    const now = new Date();
    const before = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const month = `${before.getUTCFullYear()}-${String(before.getUTCMonth() + 1).padStart(2, '0')}`;
    serve(`dbip-country-lite-${month}.csv.gz`, gzipSync('0.0.0.0,0.255.255.255,ZZ\r\n1.0.0.0,1.0.0.255,PL\r\n2a02::,2a02:ffff:ffff:ffff:ffff:ffff:ffff:ffff,DE\r\n3.0.0.0,3.0.0.255,US\r\n'));
    const { loaded, status } = run(config('dbip'));
    expect(loaded).toContain('p1_v4 {\n1.0.0.0-1.0.0.255\n}');
    expect(loaded).toContain('p1_v6 {\n2a02::-2a02:ffff:ffff:ffff:ffff:ffff:ffff:ffff\n}');
    expect(status).toMatchObject({ source: 'dbip', version: month, result: 'ok' });
  });
});
