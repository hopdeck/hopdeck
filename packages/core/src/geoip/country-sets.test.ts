// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { describe, expect, it } from 'vitest';
import { findTableInConfig, parseNft, type ConfigFile } from '../firewall/config-file.ts';
import { normalizedTable } from '../firewall/history.ts';
import { planPortForward } from '../firewall/port-forward.ts';
import { ruleCommands } from '../firewall/rule-commands.ts';
import { emptyRule, renderRule, type RuleForm } from '../firewall/rule-form.ts';
import { parseRuleset } from '../firewall/ruleset.ts';
import {
  COUNTRY_SET_COMMENT,
  COUNTRY_SETS_FILE,
  countrySetBlock,
  countrySetName,
  countrySetOf,
  countrySetsFile,
  countrySetsIn,
  countrySetsInFile,
  countrySetsNamed,
  countrySetsOfRuleset,
  emptyCountrySets,
  fillCountrySets,
  otherVersionRule,
  withCountryElementsCounted,
  withCountryElementsOf,
  withIpVersion,
  withoutCountryElements,
} from './country-sets.ts';

const COUNTRIES = {
  PL: { v4: ['192.0.2.0/24', '198.51.100.0-198.51.100.9'], v6: ['2001:db8:1::/48'] },
  DE: { v4: ['192.0.3.0/24'], v6: [] },
};

/** A table as nft lists it, with a set of countries, someone's set of a like name, and a set of their own. */
const table = (elements: string) => `table inet filter {
\tcomment "managed by hopdeck"
\tset geo_de_pl_v4 {
\t\ttype ipv4_addr
\t\tflags interval
\t\tauto-merge
\t\tcomment "${COUNTRY_SET_COMMENT}"
${elements}\t}

\tset geo_fr_v4 {
\t\ttype ipv4_addr
\t\tflags interval
\t\telements = { 203.0.113.0/24 }
\t}

\tchain input {
\t\ttype filter hook input priority filter; policy accept;
\t\tip saddr != @geo_de_pl_v4 tcp dport 22 counter packets 5 bytes 300 drop
\t}
}
`;
const FULL = '\t\telements = { 192.0.2.0/23, 198.51.100.0-198.51.100.9,\n\t\t\t     203.0.113.0/24 }\n';

describe('sets of countries', () => {
  it('are named after their countries, and only such names are read back', () => {
    expect(countrySetName(['PL', 'de', 'PL'], 'v4')).toBe('geo_de_pl_v4');
    expect(countrySetOf('@geo_de_pl_v6')).toEqual({ countries: ['DE', 'PL'], version: 'v6' });
    for (const other of ['geo_p1_v4_3', 'geo_v4', 'geo_pol_v4', 'p1_v4', '192.0.2.0/24']) expect(countrySetOf(other)).toBeUndefined();
    expect(countrySetsNamed('ip saddr @geo_pl_v4 ip daddr != @geo_de_v4 log prefix "@geo_fr_v4 " drop')).toEqual(['geo_pl_v4', 'geo_de_v4']);
  });

  it('lose and get back their networks, someone else’s set of a like name left alone', () => {
    const bare = withoutCountryElements(table(FULL));
    expect(bare).toBe(table(''));
    expect(bare).toContain('203.0.113.0/24');
    expect(withCountryElementsOf(bare, table(FULL))).toBe(table(FULL));
    expect(withCountryElementsCounted(table(FULL))).toBe(table('\t\telements = { … 3 elements … }\n'));
    expect(withCountryElementsCounted(bare)).toBe(bare);
    expect(emptyCountrySets(bare)).toEqual(['geo_de_pl_v4']);
    expect(emptyCountrySets(table(FULL))).toEqual([]);
    // Elements written as a text editor might, their brace on a line of its own.
    expect(withoutCountryElements(table('\t\telements = {\n\t\t\t192.0.2.0/24\n\t\t}\n'))).toBe(table(''));
    // What the files and the history keep.
    expect(normalizedTable(table(FULL))).toBe(normalizedTable(table('')));
  });

  it('are filled from the data, merged across their countries', () => {
    const { text, unknown } = fillCountrySets(table(''), COUNTRIES);
    expect(unknown).toEqual([]);
    expect(text).toContain('elements = { 192.0.2.0/23,\n\t\t\t     198.51.100.0-198.51.100.9 }');
    expect(countrySetsIn(text)).toEqual([{ name: 'geo_de_pl_v4', countries: ['DE', 'PL'], version: 'v4', networks: 2 }]);
    expect(fillCountrySets(table(''), { PL: COUNTRIES.PL }).unknown).toEqual(['DE']);
    expect(countrySetsOfRuleset(`table ip other {\n}\n${text}`)).toMatchObject([{ family: 'inet', table: 'filter', managed: true, networks: 2 }]);
  });

  it('come, go and change in place with the rules, without touching the others', () => {
    const annotated = table(FULL)
      .replace(/ drop$/m, ' drop # handle 7')
      .replace('chain input {', 'chain input { # handle 1');
    const block = countrySetBlock('geo_fr_pl_v6').lines;
    const more = table(FULL)
      .replace('\tchain input', `${[block[0], ...block.slice(1, -1), '\t\telements = { 2001:db8:1::/48 }', '\t}'].join('\n')}\n\n\tchain input`)
      .replace(' drop\n', ' drop\n\t\tip6 saddr @geo_fr_pl_v6 accept\n');
    expect(ruleCommands('inet', 'filter', annotated, more)).toMatchObject({
      added: 1,
      replaced: 0,
      countrySets: 1,
      script: [
        `add set inet filter geo_fr_pl_v6 { type ipv6_addr; flags interval; auto-merge; comment "${COUNTRY_SET_COMMENT}"; elements = { 2001:db8:1::/48 }; }`,
        'add rule inet filter input ip6 saddr @geo_fr_pl_v6 accept',
        '',
      ].join('\n'),
    });
    // New networks alone: the rules keep their handles and counters.
    expect(ruleCommands('inet', 'filter', annotated, table('\t\telements = { 192.0.2.0/24 }\n'))).toEqual({
      added: 0,
      removed: 0,
      replaced: 0,
      countrySets: 1,
      script: 'flush set inet filter geo_de_pl_v4\nadd element inet filter geo_de_pl_v4 { 192.0.2.0/24 }\n',
    });
    // The last rule that names it goes, and the set after it.
    const without = table('').replace(/\tset geo_de_pl_v4 \{[^}]*\}\n\n/, '').replace(/.*@geo_de_pl_v4.*\n/, '');
    expect(ruleCommands('inet', 'filter', annotated, without)?.script).toBe('delete rule inet filter input handle 7\ndelete set inet filter geo_de_pl_v4\n');
  });

  it('have a file of their own for boot, which does not count as a second definition of the table', () => {
    const declared = table('');
    const places = countrySetsInFile(`define X = 1\n${declared.replaceAll('\t', '  ')}`);
    expect(places).toEqual([{ family: 'inet', table: 'filter', name: 'geo_de_pl_v4' }]);
    const file = countrySetsFile(places, [table(FULL)])!;
    expect(file).toMatch(/^# Written by hopdeck/);
    expect(countrySetsInFile(file)).toEqual(places);
    expect(file).toContain('203.0.113.0/24 }\n\t}\n}\n');
    expect(file).not.toContain('chain');
    // Nothing to write for a set that holds nothing.
    expect(countrySetsFile(places, [declared])).toBeUndefined();

    const config = (path: string, text: string): ConfigFile => ({ path, text, statements: parseNft(text), included: new Map() });
    const main = config('/etc/nftables.conf', `${declared}\ninclude "${COUNTRY_SETS_FILE}"\n`);
    main.included.set(main.statements.at(-1)!.start, [config(COUNTRY_SETS_FILE, file)]);
    expect(findTableInConfig(main, 'inet', 'filter')).toMatchObject({ file: { path: '/etc/nftables.conf' } });
    expect(findTableInConfig(main, 'inet', 'filter').problem).toBeUndefined();
  });
});

describe('a port forward in a table with rules by country', () => {
  it('leaves the networks on the host', () => {
    const name = { family: 'ip', table: 'nat' };
    const listing = `table ip nat {\n\tset geo_de_pl_v4 {\n\t\ttype ipv4_addr\n\t\tflags interval\n\t\tauto-merge\n\t\tcomment "${COUNTRY_SET_COMMENT}"\n${FULL}\t}\n\n\tchain prerouting {\n\t\ttype nat hook prerouting priority dstnat; policy accept;\n\t}\n}\n`;
    const ruleset = parseRuleset({
      nftables: [
        { table: { family: 'ip', name: 'nat', handle: 1, comment: 'managed by hopdeck' } },
        { set: { ...name, name: 'geo_de_pl_v4', type: 'ipv4_addr', handle: 2 } },
        { chain: { ...name, name: 'prerouting', handle: 3, type: 'nat', hook: 'prerouting', prio: -100, policy: 'accept' } },
      ],
    });
    const plan = planPortForward(ruleset, listing, { name: 'web', protocols: ['tcp'], ports: '80', inInterfaces: [], target: '192.168.1.10', outInterfaces: [], masquerade: false, log: false }, { natTable: { family: 'ip', name: 'nat', exists: true } });
    const nat = plan.changes.find((change) => change.table === 'nat')!;
    expect(nat).toMatchObject({ kind: 'replace', definition: expect.stringContaining('set geo_de_pl_v4'), base: expect.stringContaining('set geo_de_pl_v4') });
    expect(JSON.stringify(nat)).not.toContain('elements');
  });
});

describe('a rule by country for the other IP version', () => {
  const rule = (form: Partial<RuleForm>): RuleForm => ({ ...emptyRule(), ...form });
  const ssh = rule({ srcAddress: { value: '@geo_de_pl_v4', negate: true }, protocol: 'tcp', dstPort: { value: '22', negate: false }, action: { kind: 'drop' } });

  it('names the sets of that version and is otherwise the same', () => {
    expect(renderRule(otherVersionRule(ssh, 'inet')!, 'inet')).toBe('ip6 saddr != @geo_de_pl_v6 tcp dport 22 drop');
    expect(renderRule(withIpVersion(withIpVersion(ssh, 'ip6'), 'ip'), 'inet')).toBe(renderRule(ssh, 'inet'));
  });

  it('is not offered where the rule or its table is of one version', () => {
    expect(otherVersionRule(ssh, 'ip')).toBeUndefined();
    expect(otherVersionRule(rule({ dstPort: ssh.dstPort! }), 'inet')).toBeUndefined();
    expect(otherVersionRule({ ...ssh, dstAddress: { value: '192.0.2.1', negate: false } }, 'inet')).toBeUndefined();
    expect(otherVersionRule({ ...ssh, action: { kind: 'dnat', to: '192.0.2.1' } }, 'inet')).toBeUndefined();
    expect(otherVersionRule({ ...ssh, keyedLimit: { verb: 'meter', set: 'x', key: 'ip saddr', limit: { rate: 1, per: 'minute' } } }, 'inet')).toBeUndefined();
  });
});
