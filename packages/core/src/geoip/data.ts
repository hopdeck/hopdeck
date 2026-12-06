// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

/**
 * Countries' address ranges, from the registries' statistics (RIR) or from
 * DB-IP's IP to Country Lite, merged into as few ranges as they make: what
 * hopdeck loads into nft's interval sets.
 */

export type GeoSource = 'rir' | 'dbip';
export const GEO_SOURCES: readonly GeoSource[] = ['rir', 'dbip'];

/** The latest extended statistics of each regional registry, with an .md5 next to each. */
export const RIR_FILES: readonly string[] = [
  'https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest',
  'https://ftp.apnic.net/stats/apnic/delegated-apnic-extended-latest',
  'https://ftp.arin.net/pub/stats/arin/delegated-arin-extended-latest',
  'https://ftp.lacnic.net/pub/stats/lacnic/delegated-lacnic-extended-latest',
  'https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-extended-latest',
];

/** DB-IP's monthly file, e.g. for 2026-12. */
export function dbipFile(month: string): string {
  return `https://download.db-ip.com/free/dbip-country-lite-${month}.csv.gz`;
}

/** A country's ranges, as nft takes them in an interval set: "192.0.2.0/24", "198.51.100.7-198.51.100.9". */
export interface CountryRanges {
  v4: string[];
  v6: string[];
}

/** One source's data: when hopdeck fetched it, which release it is, and each country's ranges by ISO 3166 code. */
export interface GeoDataset {
  source: GeoSource;
  fetchedAt: string;
  /** The release: the newest date in the registries' files, or DB-IP's month. */
  version: string;
  countries: Record<string, CountryRanges>;
}

/** What the panel knows of a source: when it fetched it, and how many ranges each country has. */
export interface GeoSourceStatus {
  source: GeoSource;
  fetchedAt?: string;
  version?: string;
  countries?: Record<string, { v4: number; v6: number }>;
  /** Why the last fetch failed, as it failed. */
  error?: string;
}

/** The counts of a dataset's ranges, for a status. */
export function countsOf(dataset: GeoDataset): Record<string, { v4: number; v6: number }> {
  return Object.fromEntries(Object.entries(dataset.countries).map(([cc, ranges]) => [cc, { v4: ranges.v4.length, v6: ranges.v6.length }]));
}

type Range = [bigint, bigint];
type Collected = Map<string, { v4: Range[]; v6: Range[] }>;

/**
 * A registry's delegated-extended statistics: `registry|cc|type|start|value|date|status|...`.
 * IPv4 records give a count of addresses, IPv6 a prefix length. Only what is
 * allocated or assigned to someone counts; the version line, summaries and
 * comments are skipped. Returns the newest record date too.
 */
export function readRirStats(text: string, into: Collected = new Map()): { countries: Collected; newest: string } {
  let newest = '';
  for (const line of text.split('\n')) {
    if (line.startsWith('#')) continue;
    const fields = line.trim().split('|');
    if (fields.length < 7) continue;
    const [, cc, type, start, value, date, status] = fields as [string, string, string, string, string, string, string];
    if ((type !== 'ipv4' && type !== 'ipv6') || (status !== 'allocated' && status !== 'assigned') || !/^[A-Z]{2}$/.test(cc)) continue;
    const first = parseAddress(start);
    if (first === undefined || first.v6 !== (type === 'ipv6')) continue;
    const size = Number(value);
    if (!Number.isInteger(size) || size <= 0) continue;
    const last = type === 'ipv4' ? first.value + BigInt(size) - 1n : first.value + (1n << BigInt(128 - size)) - 1n;
    add(into, cc, type === 'ipv6', [first.value, last]);
    if (/^\d{8}$/.test(date) && date > newest && date !== '00000000') newest = date;
  }
  return { countries: into, newest };
}

/** DB-IP's CSV: `ip_start,ip_end,country`; ZZ is DB-IP's code for no country. */
export function readDbIp(text: string, into: Collected = new Map()): Collected {
  for (const line of text.split('\n')) {
    const [start, end, cc] = line.trim().split(',');
    if (start === undefined || end === undefined || cc === undefined || !/^[A-Z]{2}$/.test(cc) || cc === 'ZZ') continue;
    const first = parseAddress(start);
    const last = parseAddress(end);
    if (first === undefined || last === undefined || first.v6 !== last.v6 || last.value < first.value) continue;
    add(into, cc, first.v6, [first.value, last.value]);
  }
  return into;
}

/** Each country's ranges merged where they touch or overlap, sorted, written as nft takes them. */
export function mergedCountries(collected: Collected): Record<string, CountryRanges> {
  const countries: Record<string, CountryRanges> = {};
  for (const cc of [...collected.keys()].sort()) {
    const { v4, v6 } = collected.get(cc)!;
    countries[cc] = { v4: merge(v4).map((range) => rangeText(range, false)), v6: merge(v6).map((range) => rangeText(range, true)) };
  }
  return countries;
}

function add(into: Collected, cc: string, v6: boolean, range: Range): void {
  let country = into.get(cc);
  if (country === undefined) into.set(cc, (country = { v4: [], v6: [] }));
  (v6 ? country.v6 : country.v4).push(range);
}

function merge(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const merged: Range[] = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1] + 1n) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** A range as a prefix where it is one, else "first-last". */
function rangeText([start, end]: Range, v6: boolean): string {
  const bits = v6 ? 128 : 32;
  if (start === end) return formatAddress(start, v6);
  const size = end - start + 1n;
  // A power of two that starts on its own boundary is a prefix.
  if ((size & (size - 1n)) === 0n && start % size === 0n) {
    let length = bits;
    for (let rest = size; rest > 1n; rest >>= 1n) length -= 1;
    return `${formatAddress(start, v6)}/${length}`;
  }
  return `${formatAddress(start, v6)}-${formatAddress(end, v6)}`;
}

/** An IPv4 or IPv6 address as a number; undefined for anything else. */
export function parseAddress(text: string): { v6: boolean; value: bigint } | undefined {
  if (text.includes(':')) {
    const value = parseV6(text);
    return value === undefined ? undefined : { v6: true, value };
  }
  const value = parseV4(text);
  return value === undefined ? undefined : { v6: false, value };
}

function parseV4(text: string): bigint | undefined {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return undefined;
  return parts.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function parseV6(text: string): bigint | undefined {
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const groups = (part: string): number[] | undefined => {
    if (part === '') return [];
    const out: number[] = [];
    const pieces = part.split(':');
    for (const [index, piece] of pieces.entries()) {
      // An IPv4 address may end it, as in ::ffff:192.0.2.1.
      if (index === pieces.length - 1 && piece.includes('.')) {
        const v4 = parseV4(piece);
        if (v4 === undefined) return undefined;
        out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
      } else if (/^[0-9a-fA-F]{1,4}$/.test(piece)) out.push(parseInt(piece, 16));
      else return undefined;
    }
    return out;
  };
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  return [...head, ...Array<number>(missing).fill(0), ...tail].reduce((value, group) => (value << 16n) | BigInt(group), 0n);
}

/** An address as nft prints it: IPv6 with the longest run of zero groups as "::". */
export function formatAddress(value: bigint, v6: boolean): string {
  if (!v6) return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join('.');
  const groups = Array.from({ length: 8 }, (_, index) => Number((value >> BigInt(112 - index * 16)) & 0xffffn));
  let best = { start: -1, length: 0 };
  for (let index = 0; index < 8; ) {
    if (groups[index] !== 0) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < 8 && groups[end] === 0) end += 1;
    if (end - index > best.length && end - index > 1) best = { start: index, length: end - index };
    index = end;
  }
  const hex = groups.map((group) => group.toString(16));
  if (best.start === -1) return hex.join(':');
  return `${hex.slice(0, best.start).join(':')}::${hex.slice(best.start + best.length).join(':')}`;
}

/** Whether an address is in one of a country's ranges as rangeText() writes them. */
export function inRanges(address: string, ranges: readonly string[]): boolean {
  const parsed = parseAddress(address);
  if (parsed === undefined) return false;
  return ranges.some((range) => {
    const bounds = rangeBounds(range);
    return bounds !== undefined && bounds.v6 === parsed.v6 && parsed.value >= bounds.start && parsed.value <= bounds.end;
  });
}

/** The first and last address of "a", "a/len" or "a-b". */
export function rangeBounds(range: string): { v6: boolean; start: bigint; end: bigint } | undefined {
  const dash = range.indexOf('-');
  if (dash !== -1) {
    const start = parseAddress(range.slice(0, dash));
    const end = parseAddress(range.slice(dash + 1));
    return start === undefined || end === undefined || start.v6 !== end.v6 ? undefined : { v6: start.v6, start: start.value, end: end.value };
  }
  const [address, length] = range.split('/');
  const parsed = parseAddress(address!);
  if (parsed === undefined) return undefined;
  if (length === undefined) return { v6: parsed.v6, start: parsed.value, end: parsed.value };
  const bits = parsed.v6 ? 128 : 32;
  const prefix = Number(length);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return undefined;
  const span = (1n << BigInt(bits - prefix)) - 1n;
  const start = parsed.value & ~span & ((1n << BigInt(bits)) - 1n);
  return { v6: parsed.v6, start, end: start + span };
}

/**
 * A set's ranges, merged, with `minus` taken out of them and `plus` added,
 * written as nft takes them in a set: a prefix where a range is one, else
 * first-last. All of one family, that of the first.
 */
export function setRanges(ranges: readonly string[], options: { plus?: readonly string[]; minus?: readonly string[] } = {}): string[] {
  const bounds = (items: readonly string[]) => items.flatMap((item) => (rangeBounds(item) === undefined ? [] : [rangeBounds(item)!]));
  const all = bounds([...ranges, ...(options.plus ?? [])]);
  if (all.length === 0) return [];
  const v6 = all[0]!.v6;
  let merged = merge(all.filter((bound) => bound.v6 === v6).map((bound): Range => [bound.start, bound.end]));
  for (const cut of bounds(options.minus ?? []).filter((bound) => bound.v6 === v6)) {
    merged = merged.flatMap(([start, end]): Range[] => {
      if (cut.end < start || cut.start > end) return [[start, end]];
      return [
        ...(cut.start > start ? [[start, cut.start - 1n] as Range] : []),
        ...(cut.end < end ? [[cut.end + 1n, end] as Range] : []),
      ];
    });
  }
  return merged.map((range) => rangeText(range, v6));
}
