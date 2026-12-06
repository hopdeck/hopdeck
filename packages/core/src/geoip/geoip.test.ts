// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { describe, expect, it } from 'vitest';
import { blockingPolicies, emptyGeoConfig, geoProblems, geoTable, newGeoPolicy, parseGeoConfig, type GeoIpConfig } from './config.ts';
import { setRanges, formatAddress, inRanges, mergedCountries, parseAddress, rangeBounds, readDbIp, readRirStats } from './data.ts';
import { geoSetFileOf, geoUciChanges, unusedGeoSets } from './openwrt.ts';
import { previewUci } from '../openwrt/uci-edit.ts';
import { parseUciGet } from '../openwrt/uci.ts';
import { uciRestoreChanges } from '../openwrt/uci-restore.ts';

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

describe('GeoIP on OpenWrt', () => {
  it('merges a set’s ranges, taking out or adding what is never blocked', () => {
    expect(setRanges(['192.0.2.0-192.0.2.255', '198.51.100.0/23'])).toEqual(['192.0.2.0/24', '198.51.100.0/23']);
    expect(setRanges(['10.0.0.1-10.0.0.6', '10.0.0.7'])).toEqual(['10.0.0.1-10.0.0.7']);
    expect(setRanges(['192.0.2.0/24'], { minus: ['192.0.2.128/25'] })).toEqual(['192.0.2.0/25']);
    expect(setRanges(['192.0.2.0/24'], { minus: ['192.0.2.7'] })).toEqual(['192.0.2.0-192.0.2.6', '192.0.2.8-192.0.2.255']);
    expect(setRanges(['192.0.2.0/25'], { plus: ['192.0.2.128/25'] })).toEqual(['192.0.2.0/24']);
    expect(setRanges(['2001:db8::/32'], { minus: ['2001:db8::/33'] })).toEqual(['2001:db8:8000::/33']);
  });

  const firewall = parseUciGet(
    'firewall',
    JSON.stringify({
      values: {
        wan: { '.anonymous': false, '.type': 'zone', '.name': 'wan', '.index': 0, name: 'wan' },
        ssh: { '.anonymous': true, '.type': 'rule', '.name': 'cfg01', '.index': 1, name: 'Allow-SSH', src: 'wan', dest_port: '22', target: 'ACCEPT' },
      },
    }),
  );
  const geo: GeoIpConfig = { ...emptyGeoConfig(), exceptions: ['203.0.113.7'], policies: [{ ...newGeoPolicy('p1'), name: 'SSH from PL', kind: 'allow', countries: ['PL'], hooks: ['input'], ports: { protocols: ['tcp'], ports: '22' } }] };
  const countries = { PL: { v4: ['2.56.68.0-2.56.71.255'], v6: ['2a01:110::/29'] } };

  it('adds a set of each family with a file of its networks, and rules that drop, first among the rules', () => {
    const { changes, files } = geoUciChanges(firewall, geo, countries, new Map());
    expect(files.map((file) => file.path)).toEqual(['/etc/hopdeck/fw4/geo_p1_v4.1.txt', '/etc/hopdeck/fw4/geo_p1_v6.1.txt']);
    // Only from Poland: the exception and the local networks are let in too.
    expect(files[0]!.content.split('\n')).toEqual(expect.arrayContaining(['2.56.68.0/22', '203.0.113.7', '192.168.0.0/16']));
    expect(changes).toContainEqual({
      kind: 'add',
      type: 'rule',
      name: 'hopdeck_geo_p1_in_wan_v4',
      values: { name: 'GeoIP: SSH from PL (to the router, wan, IPv4)', src: 'wan', family: 'ipv4', proto: ['tcp'], dest_port: '22', ipset: '!geo_p1_v4_1', target: 'DROP' },
    });
    expect(changes).toContainEqual(expect.objectContaining({ kind: 'add', type: 'ipset', name: 'hopdeck_geo_p1_v6', values: { name: 'geo_p1_v6_1', comment: 'hopdeck GeoIP: SSH from PL', family: 'ipv6', match: ['src_net'] } }));
    // fw4 runs the loader after it loads, for the sets it made anew.
    expect(changes).toContainEqual({ kind: 'add', type: 'include', name: 'hopdeck_geo_load', values: { type: 'script', path: '/etc/hopdeck/fw4/geo-load.sh' } });
    expect(geoSetFileOf('geo_p1_v6_1')).toBe('/etc/hopdeck/fw4/geo_p1_v6.1.txt');
    const order = changes.at(-1)!;
    expect(order.kind).toBe('order');
    const preview = previewUci(firewall, changes);
    expect(preview.sections.filter((section) => section.type === 'rule').map((section) => section.name)).toEqual(['hopdeck_geo_p1_in_wan_v4', 'hopdeck_geo_p1_in_wan_v6', 'cfg01']);
  });

  it('changes nothing for the same networks, takes the next file for others, and removes what no policy wants', () => {
    const first = geoUciChanges(firewall, geo, countries, new Map());
    const applied = previewUci(firewall, first.changes);
    const kept = new Map(first.files.map((file) => [file.path, file.content]));
    expect(geoUciChanges(applied, geo, countries, kept)).toEqual({ changes: [], files: [] });
    const newer = geoUciChanges(applied, geo, { PL: { ...countries.PL, v4: ['2.56.64.0/20'] } }, kept);
    expect(newer.files.map((file) => file.path)).toEqual(['/etc/hopdeck/fw4/geo_p1_v4.2.txt']);
    // A set of a new name: the kernel's set of the name before keeps the networks before, for a rollback.
    expect(newer.changes).toEqual([
      { kind: 'set', section: 'hopdeck_geo_p1_v4', values: { name: 'geo_p1_v4_2' } },
      { kind: 'set', section: 'hopdeck_geo_p1_in_wan_v4', values: { ipset: '!geo_p1_v4_2' } },
    ]);
    expect(unusedGeoSets(previewUci(applied, newer.changes), ['geo_p1_v4_1', 'geo_p1_v4_2', 'geo_p1_v6_1', 'other'])).toEqual(['geo_p1_v4_1']);
    const none = geoUciChanges(applied, { ...geo, policies: [] }, countries, kept);
    expect(none.changes.map((change) => change.kind)).toEqual(['delete', 'delete', 'delete', 'delete', 'delete']);
  });
});

describe('GeoIP and the history of OpenWrt', () => {
  it('leaves GeoIP’s sections as they are when an older version is restored', () => {
    const section = (name: string, type: string, index: number, options: Record<string, string>) => ({ [name]: { '.anonymous': false, '.type': type, '.name': name, '.index': index, ...options } });
    const old = parseUciGet('firewall', JSON.stringify({ values: { ...section('wan', 'zone', 0, { name: 'wan' }), ...section('ssh', 'rule', 1, { name: 'SSH', target: 'ACCEPT' }) } }));
    const now = parseUciGet(
      'firewall',
      JSON.stringify({
        values: {
          ...section('wan', 'zone', 0, { name: 'wan' }),
          ...section('hopdeck_geo_p1_v4', 'ipset', 1, { name: 'geo_p1_v4', loadfile: '/etc/hopdeck/fw4/geo_p1_v4.3.txt' }),
          ...section('hopdeck_geo_p1_in_wan_v4', 'rule', 2, { ipset: 'geo_p1_v4', target: 'DROP' }),
          ...section('ssh', 'rule', 3, { name: 'SSH', target: 'REJECT' }),
        },
      }),
    );
    expect(uciRestoreChanges(now, old)).toEqual([{ kind: 'set', section: 'ssh', values: { target: 'ACCEPT' } }]);
  });
});
