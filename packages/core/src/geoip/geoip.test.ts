// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { describe, expect, it } from 'vitest';
import { blockingPolicies, emptyGeoConfig, geoProblems, geoTable, newGeoPolicy, parseGeoConfig, type GeoIpConfig } from './config.ts';
import { formatAddress, inRanges, mergedCountries, parseAddress, rangeBounds, readDbIp, readRirStats } from './data.ts';

/** As the registries print it: a version line, summaries, records of every kind and status. */
const RIPE = `2|ripencc|1796425199|261441|19700101|20261204|+0100
ripencc|*|ipv4|*|101438|summary
ripencc|*|asn|*|48687|summary
ripencc|*|ipv6|*|111316|summary
ripencc|PL|ipv4|2.56.68.0|1024|20190313|allocated|3d9408d7
ripencc|PL|ipv4|2.56.72.0|768|20190314|assigned|3d9408d7
ripencc|PL|ipv6|2a01:110::|29|20100101|allocated|abc
ripencc|PL|asn|5617|1|19950101|allocated|xyz
ripencc|DE|ipv4|5.1.0.0|256|20120101|allocated|def
ripencc||ipv4|5.2.0.0|256||reserved|
ripencc|ZZ|ipv4|5.3.0.0|256|00000000|available|
# a comment
`;

describe('GeoIP data', () => {
  it('reads and writes addresses, IPv6 shortened as nft prints it', () => {
    expect(parseAddress('192.0.2.1')).toEqual({ v6: false, value: 3221225985n });
    expect(formatAddress(parseAddress('2001:0db8:0000:0000:0000:0000:0000:0001')!.value, true)).toBe('2001:db8::1');
    expect(formatAddress(parseAddress('::ffff:192.0.2.1')!.value, true)).toBe('::ffff:c000:201');
    expect(formatAddress(parseAddress('2001:db8:0:1:0:0:0:1')!.value, true)).toBe('2001:db8:0:1::1');
    expect(parseAddress('1.2.3')).toBeUndefined();
    expect(parseAddress('1::2::3')).toBeUndefined();
  });

  it('reads the registries’ allocations and assignments, merged into ranges and prefixes', () => {
    const { countries, newest } = readRirStats(RIPE);
    expect(newest).toBe('20190314');
    // 2.56.68.0 + 1024 and 2.56.72.0 + 768 touch: one range, not a prefix.
    expect(mergedCountries(countries)).toEqual({
      DE: { v4: ['5.1.0.0/24'], v6: [] },
      PL: { v4: ['2.56.68.0-2.56.74.255'], v6: ['2a01:110::/29'] },
    });
  });

  it('reads DB-IP’s file, leaving out ZZ', () => {
    const csv = '0.0.0.0,0.255.255.255,ZZ\n1.0.0.0,1.0.0.255,AU\n1.0.1.0,1.0.3.255,CN\n1.0.4.0,1.0.7.255,AU\n2001::,2001:0:ffff:ffff:ffff:ffff:ffff:ffff,US\n';
    expect(mergedCountries(readDbIp(csv))).toEqual({
      AU: { v4: ['1.0.0.0/24', '1.0.4.0/22'], v6: [] },
      CN: { v4: ['1.0.1.0-1.0.3.255'], v6: [] },
      US: { v4: [], v6: ['2001::/32'] },
    });
  });

  it('knows which ranges an address is in', () => {
    expect(rangeBounds('10.0.0.0/8')).toEqual({ v6: false, start: 167772160n, end: 184549375n });
    expect(inRanges('2.56.70.1', ['2.56.68.0-2.56.74.255'])).toBe(true);
    expect(inRanges('2a01:110::5', ['2a01:110::/29'])).toBe(true);
    expect(inRanges('5.1.1.1', ['5.1.0.0/24'])).toBe(false);
  });
});

describe('GeoIP config', () => {
  const countries = mergedCountries(readRirStats(RIPE).countries);
  const config: GeoIpConfig = {
    ...emptyGeoConfig(),
    exceptions: ['198.51.100.7'],
    policies: [
      { ...newGeoPolicy('p1'), name: 'No DE', countries: ['DE'] },
      { ...newGeoPolicy('p2'), name: 'SSH from PL', kind: 'allow', countries: ['PL'], hooks: ['input'], ports: { protocols: ['tcp'], ports: '22, 2222' }, interfaces: ['eth0'] },
      { ...newGeoPolicy('p3'), enabled: false, countries: ['PL'] },
    ],
  };

  it('makes a table of the enabled policies: local networks first, then each policy for IPv4 and IPv6', () => {
    const table = geoTable(config, countries)!;
    expect(table).toContain('table inet hopdeck_geoip {\n\tcomment "managed by hopdeck: GeoIP"\n');
    expect(table).toContain('\tset p1_v4 {\n\t\ttype ipv4_addr\n\t\tflags interval\n\t\tauto-merge\n\t\telements = { 5.1.0.0/24 }\n\t}\n');
    expect(table).toContain('\tset p1_v6 {\n\t\ttype ipv6_addr\n\t\tflags interval\n\t\tauto-merge\n\t}\n');
    expect(table).not.toContain('p3_');
    expect(table).toContain('198.51.100.7 }');
    expect(table).toContain(
      '\tchain input {\n\t\ttype filter hook input priority filter - 10; policy accept;\n\t\tiif "lo" accept\n\t\tip saddr @local_v4 accept\n\t\tip6 saddr @local_v6 accept\n' +
        '\t\tct state new ip saddr @p1_v4 counter drop comment "No DE"\n\t\tct state new ip6 saddr @p1_v6 counter drop comment "No DE"\n' +
        '\t\tiifname "eth0" ct state new tcp dport { 22, 2222 } ip saddr != @p2_v4 counter drop comment "SSH from PL"\n',
    );
    // The forward chain has the first policy only.
    expect(table.slice(table.indexOf('chain forward'))).not.toContain('p2_v4');
    expect(geoTable({ ...config, policies: [] }, countries)).toBeUndefined();
  });

  it('says which policies would cut the admin’s own SSH connection', () => {
    expect(blockingPolicies(config, countries, '5.1.0.9', 22).map((policy) => policy.id)).toEqual(['p1', 'p2']);
    expect(blockingPolicies(config, countries, '2.56.70.1', 22)).toEqual([]);
    expect(blockingPolicies(config, countries, '2.56.70.1', 443)).toEqual([]);
    expect(blockingPolicies(config, countries, '198.51.100.7', 22)).toEqual([]);
    expect(blockingPolicies(config, countries, '192.168.1.5', 22)).toEqual([]);
  });

  it('checks what the form gives, and reads what the host keeps', () => {
    const wrong: GeoIpConfig = {
      ...emptyGeoConfig(),
      exceptions: ['nope'],
      policies: [{ ...newGeoPolicy('P 1'), countries: ['XX'], hooks: [], ports: { protocols: [], ports: '0' }, ctStates: ['open'] }],
    };
    expect(geoProblems(wrong, new Set(['PL'])).map((problem) => `${problem.field}:${problem.code}`)).toEqual([
      'id:id',
      'countries:country',
      'hooks:required',
      'protocols:required',
      'ports:ports',
      'ctStates:state',
      'exceptions:address',
    ]);
    expect(geoProblems(config, new Set(['PL', 'DE']))).toEqual([]);
    expect(parseGeoConfig(JSON.stringify(config))).toEqual(config);
    expect(parseGeoConfig('not json')).toEqual(emptyGeoConfig());
  });
});
