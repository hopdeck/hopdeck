// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { isManaged, MANAGED_COMMENT, nftName } from '../firewall/changes.ts';
import { parseNft, tableOf, words, type NftStatement } from '../firewall/config-file.ts';
import type { Family } from '../firewall/nft-json.ts';
import type { RuleForm } from '../firewall/rule-form.ts';
import { parseSetBlock } from '../firewall/set-elements.ts';
import { editableTable, type EditableBlock } from '../firewall/table-edit.ts';
import { setRanges, type CountryRanges, type GeoSource } from './data.ts';

/**
 * Countries as a match of an ordinary rule: `ip saddr @geo_de_pl_v4`, with a
 * named set in the rule's own table. The set's name says which countries it
 * holds, its comment that hopdeck makes it: hopdeck declares the set when a
 * rule names it, fills it from the countries' data, refreshes it with each
 * release and takes it away with the last rule that names it.
 *
 * Only the declaration goes into the file that defines the table and into
 * the history. The networks, thousands of them, go into a file of their own.
 */

/** The comment of the sets hopdeck makes of countries; a set without it is someone else's, whatever its name. */
export const COUNTRY_SET_COMMENT = `${MANAGED_COMMENT}: GeoIP`;

/** The countries one match may name: nft's names end at 255 characters. "All but these" is the match negated. */
export const MAX_SET_COUNTRIES = 80;

/**
 * The file of the sets' networks, which the main configuration includes at
 * its end. It defines each table again with only the sets, which nft adds to
 * the table the other file makes, whichever comes first.
 */
export const COUNTRY_SETS_FILE = '/etc/hopdeck/geoip/sets.nft';

const NAME = /^geo_((?:[a-z]{2}_)+)v([46])$/;
/** Where a rule's text names a country set. */
const REFERENCE = /@(geo_(?:[a-z]{2}_)+v[46])(?![A-Za-z0-9_./-])/g;

export interface CountrySet {
  /** ISO 3166 codes, sorted. */
  countries: string[];
  version: 'v4' | 'v6';
}

/** The name of the set of these countries' networks: geo_de_pl_v4. */
export function countrySetName(countries: readonly string[], version: CountrySet['version']): string {
  return `geo_${[...new Set(countries.map((cc) => cc.toLowerCase()))].sort().join('_')}_${version}`;
}

/** The countries a set's name stands for, also written as a rule does, "@geo_de_pl_v4"; undefined for any other name. */
export function countrySetOf(name: string): CountrySet | undefined {
  const match = NAME.exec(name.trim().replace(/^@/, ''));
  if (match === null) return undefined;
  return { countries: match[1]!.split('_').filter((cc) => cc !== '').map((cc) => cc.toUpperCase()), version: match[2] === '6' ? 'v6' : 'v4' };
}

/** The country sets a rule's text names. */
export function countrySetsNamed(rule: string): string[] {
  return [...rule.replace(/"[^"]*"/g, '""').matchAll(REFERENCE)].map((match) => match[1]!);
}

/** A country set's block in a table's definition, without its networks: hopdeck fills it in on the server. */
export function countrySetBlock(name: string): EditableBlock {
  const type = countrySetOf(name)?.version === 'v6' ? 'ipv6_addr' : 'ipv4_addr';
  return {
    kind: 'set',
    name,
    lines: [`\tset ${name} {`, `\t\ttype ${type}`, '\t\tflags interval', '\t\tauto-merge', `\t\tcomment "${COUNTRY_SET_COMMENT}"`, '\t}'],
  };
}

/** Whether a set's lines declare a set hopdeck makes of countries: its name and its comment. */
export function isCountrySet(name: string, lines: readonly string[]): boolean {
  return countrySetOf(name) !== undefined && lines.some((line) => line.trim().replace(/;$/, '') === `comment "${COUNTRY_SET_COMMENT}"`);
}

/** A country set in a text, by lines: where it starts and ends, and where its elements do. */
interface Found {
  name: string;
  start: number;
  end: number;
  elements?: { start: number; end: number };
}

/** The country sets a listing or definition declares, as nft lays them out. */
function findSets(lines: readonly string[]): Found[] {
  const found: Found[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const head = /^\s*set (\S+) \{(?: # handle \d+)?$/.exec(lines[at]!);
    if (head === null || countrySetOf(head[1]!) === undefined) continue;
    const set: Found = { name: head[1]!, start: at, end: at };
    let inside = at + 1;
    for (; inside < lines.length && lines[inside]!.trim() !== '}'; inside += 1) {
      if (!/^\s*elements = \{/.test(lines[inside]!)) continue;
      const start = inside;
      while (inside < lines.length - 1 && !lines[inside]!.includes('}')) inside += 1;
      set.elements = { start, end: inside };
    }
    set.end = Math.min(inside, lines.length - 1);
    if (isCountrySet(set.name, lines.slice(set.start, set.end))) found.push(set);
    at = set.end;
  }
  return found;
}

/** The text with each country set's elements changed: to other lines, or left out. */
function withElements(text: string, elements: (set: Found, lines: readonly string[]) => readonly string[]): string {
  if (!text.includes(COUNTRY_SET_COMMENT)) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let at = 0;
  for (const set of findSets(lines)) {
    out.push(...lines.slice(at, set.start));
    const own = lines.slice(set.start, set.end);
    const declaration = set.elements === undefined ? own : own.filter((_, index) => index + set.start < set.elements!.start || index + set.start > set.elements!.end);
    out.push(...declaration, ...elements(set, lines), lines[set.end]!);
    at = set.end + 1;
  }
  out.push(...lines.slice(at));
  return out.join('\n');
}

/** A listing or definition with its country sets declared only, as the files, the history and the editor have them. */
export function withoutCountryElements(text: string): string {
  return withElements(text, () => []);
}

/** A country set's elements as a listing has them, line by line; undefined when it has none. */
function elementLines(set: Found, lines: readonly string[]): string[] | undefined {
  return set.elements === undefined ? undefined : lines.slice(set.elements.start, set.elements.end + 1);
}

/** The text with the country sets it only declares filled from `source`, a listing of the same table. */
export function withCountryElementsOf(text: string, source: string | undefined): string {
  if (source === undefined || !text.includes(COUNTRY_SET_COMMENT)) return text;
  const lines = source.split('\n');
  const there = new Map(findSets(lines).map((set) => [set.name, elementLines(set, lines)]));
  return withElements(text, (set, own) => elementLines(set, own) ?? there.get(set.name) ?? []);
}

/** The text with the networks of each country set counted, for a review: which countries is what one chose, and the rules are what is to be read. */
export function withCountryElementsCounted(text: string): string {
  return withElements(text, (set, lines) => {
    const count = networkCount(elementLines(set, lines));
    return count === 0 ? [] : [`\t\telements = { … ${count} elements … }`];
  });
}

function networkCount(elements: readonly string[] | undefined): number {
  return elements?.join(' ').replace(/^[^{]*\{/, '').split(',').filter((item) => item.replace('}', '').trim() !== '').length ?? 0;
}

/** The country sets a text declares without networks: what fillCountrySets() would fill. */
export function emptyCountrySets(text: string): string[] {
  if (!text.includes(COUNTRY_SET_COMMENT)) return [];
  return findSets(text.split('\n')).flatMap((set) => (set.elements === undefined ? [set.name] : []));
}

/** The definition with the country sets it declares without networks filled from the countries' data. */
export function fillCountrySets(definition: string, countries: Readonly<Record<string, CountryRanges>>): { text: string; unknown: string[] } {
  const unknown = new Set<string>();
  const text = withElements(definition, (set, lines) => {
    const own = elementLines(set, lines);
    if (own !== undefined) return own;
    const { countries: codes, version } = countrySetOf(set.name)!;
    for (const cc of codes) if (countries[cc] === undefined) unknown.add(cc);
    const ranges = setRanges(codes.flatMap((cc) => countries[cc]?.[version] ?? []));
    return ranges.length === 0 ? [] : [`\t\telements = { ${ranges.join(',\n\t\t\t     ')} }`];
  });
  return { text, unknown: [...unknown] };
}

/** A country set of a table as a listing shows it. */
export interface ListedCountrySet extends CountrySet {
  name: string;
  /** How many networks it holds. */
  networks: number;
}

/** The country sets a text declares, with how many networks each holds. */
export function countrySetsIn(text: string): ListedCountrySet[] {
  if (!text.includes(COUNTRY_SET_COMMENT)) return [];
  const lines = text.split('\n');
  return findSets(lines).map((set) => ({
    name: set.name,
    ...countrySetOf(set.name)!,
    networks: networkCount(elementLines(set, lines)),
  }));
}

/**
 * nft commands that change a table's country sets from `before` to `after`
 * (its set blocks) without touching anything else of the table: the sets to
 * add and refill first, then, once no rule names them, the sets to delete.
 * As commands, not as a block: nft 0.9.8 crashes on commands that follow a
 * table block in one file.
 */
export function countrySetCommands(family: Family, table: string, before: readonly EditableBlock[], after: readonly EditableBlock[]): { first: string[]; last: string[]; changed: number } {
  const target = (name: string) => `${family} ${nftName(table)} ${nftName(name)}`;
  const first: string[] = [];
  let changed = 0;
  for (const block of after) {
    const elements = elementsOf(block);
    const old = before.find((candidate) => candidate.name === block.name);
    if (old === undefined) {
      const type = countrySetOf(block.name)!.version === 'v6' ? 'ipv6_addr' : 'ipv4_addr';
      // With its elements in the same command: nft 1.0.6 sends those added to a set declared before them in the same file twice.
      const own = elements.length === 0 ? '' : ` elements = { ${elements.join(', ')} };`;
      first.push(`add set ${target(block.name)} { type ${type}; flags interval; auto-merge; comment "${COUNTRY_SET_COMMENT}";${own} }`);
      changed += 1;
      continue;
    }
    const had = elementsOf(old);
    if (had.length === elements.length && had.every((element, index) => element === elements[index])) continue;
    first.push(`flush set ${target(block.name)}`);
    if (elements.length > 0) first.push(`add element ${target(block.name)} { ${elements.join(', ')} }`);
    changed += 1;
  }
  const gone = before.filter((block) => !after.some((candidate) => candidate.name === block.name));
  return { first, last: gone.map((block) => `delete set ${target(block.name)}`), changed: changed + gone.length };
}

function elementsOf(block: EditableBlock): string[] {
  return parseSetBlock(block.lines.map((line) => line.replace(/^\t/, '')).join('\n'))?.elements ?? [];
}

/** The country sets of a whole ruleset, `nft list ruleset` without handles, with the table each is in. */
export function countrySetsOfRuleset(listing: string): (ListedCountrySet & { family: Family; table: string; managed: boolean })[] {
  if (!listing.includes(COUNTRY_SET_COMMENT)) return [];
  const found: (ListedCountrySet & { family: Family; table: string; managed: boolean })[] = [];
  const lines = listing.split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    const head = /^table (\S+) (.+) \{$/.exec(lines[at]!);
    if (head === null) continue;
    const end = lines.indexOf('}', at);
    const own = lines.slice(at, end === -1 ? lines.length : end + 1);
    const comment = own.map((line) => /^\tcomment "(.*)"$/.exec(line)?.[1]).find((text) => text !== undefined);
    const managed = isManaged({ ...(comment !== undefined && { comment }) });
    const place = { family: head[1] as Family, table: head[2]!.replace(/^"(.*)"$/, '$1'), managed };
    found.push(...countrySetsIn(own.join('\n')).map((set) => ({ ...set, ...place })));
    at += own.length - 1;
  }
  return found;
}

/** Where a set of countries is: in which table, and its own name. */
export interface CountrySetPlace {
  family: Family;
  table: string;
  name: string;
}

/** The country sets the tables of a configuration file declare, however the file lays them out. */
export function countrySetsInFile(text: string): CountrySetPlace[] {
  if (!text.includes(COUNTRY_SET_COMMENT)) return [];
  return parseNft(text).flatMap((statement) => {
    const table = tableOf(text, statement);
    if (table === undefined) return [];
    return statement.block!.body.flatMap((inner) => {
      const name = setName(text, inner);
      return name !== undefined && isCountrySet(name, inner.block!.body.map((line) => line.text)) ? [{ family: table.family, table: table.name, name }] : [];
    });
  });
}

function setName(text: string, statement: NftStatement): string | undefined {
  if (statement.block === undefined) return undefined;
  const head = words(text.slice(statement.start, statement.block.open));
  return head[0] === 'set' && head.length === 2 ? head[1]! : undefined;
}

const FILE_HEAD = `# Written by hopdeck: the networks of the countries that rules name, for the
# sets the tables declare. hopdeck writes it anew with each change and each
# release of the countries' data; what is changed here by hand is lost.
`;

/**
 * The file of the networks of the sets at `places`, taken from the first of
 * `sources` (listings of the ruleset) whose set has any. Undefined when
 * there is no set to write.
 */
export function countrySetsFile(places: readonly CountrySetPlace[], sources: readonly string[]): string | undefined {
  const tables = new Map<string, string[]>();
  for (const { family, table, name } of places) {
    const block = sources
      .map((source) => editableTable(source, family, table)?.parts.find((part) => part.kind === 'block' && part.block.kind === 'set' && part.block.name === name))
      .flatMap((part) => (part?.kind === 'block' && elementsOf(part.block).length > 0 ? [part.block] : []))[0];
    if (block === undefined) continue;
    const key = `table ${family} ${nftName(table)} {`;
    tables.set(key, [...(tables.get(key) ?? []), ...block.lines]);
  }
  if (tables.size === 0) return undefined;
  return `${FILE_HEAD}${[...tables].map(([opening, lines]) => `${opening}\n${lines.join('\n')}\n}\n`).join('')}`;
}

/** Which release of which source a country set was made from; kept with the host's GeoIP policies. */
export interface CountrySetRelease extends CountrySetPlace {
  source: GeoSource;
  version: string;
  at: string;
}

/** The address fields of a rule's form that match countries. */
export function ruleCountries(form: RuleForm): { srcAddress?: CountrySet; dstAddress?: CountrySet } {
  const source = form.srcAddress === undefined ? undefined : countrySetOf(form.srcAddress.value);
  const destination = form.dstAddress === undefined ? undefined : countrySetOf(form.dstAddress.value);
  return { ...(source !== undefined && { srcAddress: source }), ...(destination !== undefined && { dstAddress: destination }) };
}

/** The form for IPv4 or IPv6, its country sets those of that version; other addresses stay as typed. */
export function withIpVersion(form: RuleForm, ipVersion: 'ip' | 'ip6'): RuleForm {
  const next: RuleForm = { ...form, ipVersion };
  for (const field of ['srcAddress', 'dstAddress'] as const) {
    const match = form[field];
    const set = match === undefined ? undefined : countrySetOf(match.value);
    if (match !== undefined && set !== undefined) next[field] = { ...match, value: `@${countrySetName(set.countries, ipVersion === 'ip6' ? 'v6' : 'v4')}` };
  }
  return next;
}

/**
 * The same rule for the other IP version: a rule matches the addresses of
 * one, so a rule by country needs two to cover both. Undefined when what
 * else the rule says is of one version only: an address, ICMP, where NAT
 * leads, a limit per address.
 */
export function otherVersionRule(form: RuleForm, family: Family): RuleForm | undefined {
  if (family !== 'inet' && family !== 'bridge' && family !== 'netdev') return undefined;
  const countries = ruleCountries(form);
  if (countries.srcAddress === undefined && countries.dstAddress === undefined) return undefined;
  for (const field of ['srcAddress', 'dstAddress'] as const) if (form[field] !== undefined && countries[field] === undefined) return undefined;
  if (form.icmpType !== undefined || form.protocol === 'icmp' || form.protocol === 'icmpv6') return undefined;
  if (form.keyedLimit !== undefined) return undefined;
  const { action } = form;
  if (action.kind === 'snat' || action.kind === 'dnat' || (action.kind === 'vmap' && /\bip6?\b/.test(action.key))) return undefined;
  if (action.kind === 'reject' && action.with !== undefined && /^icmp(v6)? /.test(action.with)) return undefined;
  return withIpVersion(form, form.ipVersion === 'ip6' ? 'ip' : 'ip6');
}
