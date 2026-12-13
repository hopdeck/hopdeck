// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { MANAGED_COMMENT } from '../firewall/changes.ts';
import type { DeploymentView } from '../hosts.ts';
import type { UciPlanView } from '../openwrt/uci.ts';
import type { CountrySetRelease } from './country-sets.ts';
import { inRanges, rangeBounds, type CountryRanges, type GeoSource } from './data.ts';

/**
 * A host's GeoIP: rules by country that hopdeck turns into a table of its
 * own, `inet hopdeck_geoip`, with an interval set of each policy's countries
 * and base chains hooked in before the usual filter. That table can only
 * drop: what it lets through, the host's other tables still decide on.
 */

export const GEOIP_TABLE = 'hopdeck_geoip';
/** Its base chains run just before the filter priority, where most tables hook. */
export const GEOIP_PRIORITY = 'filter - 10';
/** Connection states a policy may be limited to, as ct state names them. */
export const GEOIP_CT_STATES = ['new', 'established', 'related', 'invalid', 'untracked'] as const;

export interface GeoIpConfig {
  version: 1;
  source: GeoSource;
  policies: GeoPolicy[];
  /** Addresses and networks no policy blocks, such as an office's. Loopback and private networks never are. */
  exceptions: string[];
  /**
   * How the table follows new releases of the data: manual, by review in the
   * tab; panel, by the panel while it runs; host, by a timer on the host,
   * which fetches the data itself.
   */
  refresh: GeoRefresh;
  /** The release the host's table was made from, and when; written by hopdeck when it applies one. */
  applied?: { source: GeoSource; version: string; at: string };
  /** The release each set of countries that rules name was made from; written by hopdeck as it fills them. */
  sets?: CountrySetRelease[];
}

export type GeoRefresh = 'manual' | 'panel' | 'host';
export const GEO_REFRESH: readonly GeoRefresh[] = ['manual', 'panel', 'host'];

export interface GeoPolicy {
  /** Names its sets: 1 to 8 small letters or digits. */
  id: string;
  name: string;
  enabled: boolean;
  /** block: drop what comes from these countries; allow: drop what does not. */
  kind: 'block' | 'allow';
  countries: string[];
  /** Traffic to the host itself, traffic it forwards (port forwards included), or both. */
  hooks: ('input' | 'forward')[];
  /** Only for these TCP/UDP ports ("22, 8443", "1000-2000"); none for all traffic. */
  ports?: { protocols: ('tcp' | 'udp')[]; ports: string };
  /** Only for what comes in on these interfaces; none for all. */
  interfaces: string[];
  /** On OpenWrt, the zones it is for, by where packets come from; wan when none is given. */
  zones?: string[];
  /** Only for these connection states; none for every packet. */
  ctStates: string[];
}

export function emptyGeoConfig(): GeoIpConfig {
  return { version: 1, source: 'rir', policies: [], exceptions: [], refresh: 'manual' };
}

/** A new policy: block new connections from no country yet, to the host and through it. */
export function newGeoPolicy(id: string): GeoPolicy {
  return { id, name: '', enabled: true, kind: 'block', countries: [], hooks: ['input', 'forward'], interfaces: [], ctStates: ['new'] };
}

/** A free id for another policy. */
export function nextPolicyId(policies: readonly GeoPolicy[]): string {
  let n = policies.length + 1;
  while (policies.some((policy) => policy.id === `p${n}`)) n += 1;
  return `p${n}`;
}

/** Reads a config as the host keeps it; what it cannot read comes back empty. */
export function parseGeoConfig(text: string | undefined): GeoIpConfig {
  try {
    const data = JSON.parse(text ?? '') as Partial<GeoIpConfig>;
    if (data.version !== 1 || !Array.isArray(data.policies)) return emptyGeoConfig();
    return {
      version: 1,
      source: data.source === 'dbip' ? 'dbip' : 'rir',
      policies: data.policies,
      exceptions: Array.isArray(data.exceptions) ? data.exceptions : [],
      refresh: GEO_REFRESH.includes(data.refresh as GeoRefresh) ? data.refresh! : 'manual',
      ...(data.applied !== undefined && typeof data.applied.version === 'string' && { applied: data.applied }),
      ...(Array.isArray(data.sets) && { sets: data.sets.filter((set) => typeof set?.name === 'string' && typeof set.table === 'string' && typeof set.version === 'string') }),
    };
  } catch {
    return emptyGeoConfig();
  }
}

/** Whether two configs make the same table: the same source, policies and exceptions; how it is refreshed aside. */
export function sameGeoTable(a: GeoIpConfig, b: GeoIpConfig): boolean {
  const table = (config: GeoIpConfig) => JSON.stringify([config.source, config.policies, config.exceptions]);
  return table(a) === table(b);
}

/** What is wrong where, for the form to say in its language. */
export interface GeoProblem {
  policy?: string;
  field: 'id' | 'name' | 'countries' | 'hooks' | 'ports' | 'protocols' | 'interfaces' | 'zones' | 'ctStates' | 'exceptions';
  code: 'id' | 'required' | 'country' | 'ports' | 'interface' | 'zone' | 'state' | 'address' | 'duplicate';
  value?: string;
}

/** Checks a config before hopdeck builds a table of it; `known` are the countries the data has. */
export function geoProblems(config: GeoIpConfig, known?: ReadonlySet<string>): GeoProblem[] {
  const problems: GeoProblem[] = [];
  const ids = new Set<string>();
  for (const policy of config.policies) {
    const at = (field: GeoProblem['field'], code: GeoProblem['code'], value?: string) => problems.push({ policy: policy.id, field, code, ...(value !== undefined && { value }) });
    if (!/^[a-z0-9]{1,8}$/.test(policy.id)) at('id', 'id', policy.id);
    else if (ids.has(policy.id)) at('id', 'duplicate', policy.id);
    ids.add(policy.id);
    if (policy.name.includes('"') || policy.name.length > 64) at('name', 'required', policy.name);
    if (policy.countries.length === 0) at('countries', 'required');
    for (const cc of policy.countries) if (!/^[A-Z]{2}$/.test(cc) || (known !== undefined && !known.has(cc))) at('countries', 'country', cc);
    if (policy.hooks.length === 0) at('hooks', 'required');
    if (policy.ports !== undefined) {
      if (policy.ports.protocols.length === 0) at('protocols', 'required');
      if (!validPorts(policy.ports.ports)) at('ports', 'ports', policy.ports.ports);
    }
    for (const name of policy.interfaces) if (!/^[^\s"'\\]{1,15}$/.test(name)) at('interfaces', 'interface', name);
    // A zone's name goes into the names of the policy's UCI sections.
    for (const zone of policy.zones ?? []) if (!/^[A-Za-z0-9_]{1,20}$/.test(zone)) at('zones', 'zone', zone);
    for (const state of policy.ctStates) if (!(GEOIP_CT_STATES as readonly string[]).includes(state)) at('ctStates', 'state', state);
  }
  for (const exception of config.exceptions) if (rangeBounds(exception) === undefined) problems.push({ field: 'exceptions', code: 'address', value: exception });
  return problems;
}

/** "22", "1000-2000", or several separated by commas or spaces. */
function validPorts(text: string): boolean {
  const items = text.split(/[\s,]+/).filter((item) => item !== '');
  return (
    items.length > 0 &&
    items.every((item) => {
      const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(item);
      if (match === null) return false;
      const [from, to] = [Number(match[1]), Number(match[2] ?? match[1])];
      return from >= 1 && to <= 65535 && from <= to;
    })
  );
}

/** Networks no policy may block: loopback, private, link-local, unique local. */
export const LOCAL_V4 = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'];
export const LOCAL_V6 = ['::1', 'fe80::/10', 'fc00::/7'];

/**
 * The table a config makes, as nft lists tables: for each enabled policy a
 * set of its countries' IPv4 ranges and one of their IPv6 ranges, and a base
 * chain for each hook a policy is for. Loopback, local networks and the
 * exceptions are let past first; then each policy drops what it is for.
 * Undefined when no policy is enabled: then the table has no reason to be.
 */
export function geoTable(config: GeoIpConfig, countries: Readonly<Record<string, CountryRanges>>): string | undefined {
  const policies = config.policies.filter((policy) => policy.enabled);
  if (policies.length === 0) return undefined;
  const lines = [`table inet ${GEOIP_TABLE} {`, `\tcomment "${MANAGED_COMMENT}: GeoIP"`];
  const set = (name: string, type: string, elements: readonly string[]) => {
    lines.push(`\tset ${name} {`, `\t\ttype ${type}`, '\t\tflags interval', '\t\tauto-merge');
    if (elements.length > 0) lines.push(`\t\telements = { ${elements.join(',\n\t\t\t     ')} }`);
    lines.push('\t}');
  };
  const exceptions = { v4: config.exceptions.filter((item) => !item.includes(':')), v6: config.exceptions.filter((item) => item.includes(':')) };
  set('local_v4', 'ipv4_addr', [...LOCAL_V4, ...exceptions.v4]);
  set('local_v6', 'ipv6_addr', [...LOCAL_V6, ...exceptions.v6]);
  for (const policy of policies) {
    const ranges = (family: 'v4' | 'v6') => policy.countries.flatMap((cc) => countries[cc]?.[family] ?? []);
    set(`${policy.id}_v4`, 'ipv4_addr', ranges('v4'));
    set(`${policy.id}_v6`, 'ipv6_addr', ranges('v6'));
  }
  for (const hook of ['input', 'forward'] as const) {
    const here = policies.filter((policy) => policy.hooks.includes(hook));
    if (here.length === 0) continue;
    lines.push(`\tchain ${hook} {`, `\t\ttype filter hook ${hook} priority ${GEOIP_PRIORITY}; policy accept;`);
    if (hook === 'input') lines.push('\t\tiif "lo" accept');
    lines.push('\t\tip saddr @local_v4 accept', '\t\tip6 saddr @local_v6 accept');
    for (const policy of here) lines.push(...policyRules(policy).map((rule) => `\t\t${rule}`));
    lines.push('\t}');
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/** A policy's rules: one for IPv4, one for IPv6, named after the policy. */
function policyRules(policy: GeoPolicy): string[] {
  const parts: string[] = [];
  if (policy.interfaces.length > 0) parts.push(`iifname ${list(policy.interfaces.map((name) => `"${name}"`))}`);
  if (policy.ctStates.length > 0) parts.push(`ct state ${list(policy.ctStates)}`);
  if (policy.ports !== undefined) {
    const ports = list(policy.ports.ports.split(/[\s,]+/).filter((item) => item !== ''));
    const [only] = policy.ports.protocols;
    parts.push(policy.ports.protocols.length === 1 ? `${only} dport ${ports}` : `meta l4proto { tcp, udp } th dport ${ports}`);
  }
  const match = parts.join(' ');
  const comment = `comment "${policy.name.trim() === '' ? policy.id : policy.name.trim()}"`;
  const not = policy.kind === 'allow' ? '!= ' : '';
  return [
    `${match === '' ? '' : `${match} `}ip saddr ${not}@${policy.id}_v4 counter drop ${comment}`,
    `${match === '' ? '' : `${match} `}ip6 saddr ${not}@${policy.id}_v6 counter drop ${comment}`,
  ];
}

function list(items: readonly string[]): string {
  return items.length === 1 ? items[0]! : `{ ${items.join(', ')} }`;
}

/**
 * The policies that would drop a connection from `address` to `port` (TCP)
 * on the host: to warn before the admin's own SSH connection is cut. What
 * comes in on which interface hopdeck does not know, so interfaces are not
 * taken into account.
 */
export function blockingPolicies(config: GeoIpConfig, countries: Readonly<Record<string, CountryRanges>>, address: string, port: number): GeoPolicy[] {
  const local = [...LOCAL_V4, ...LOCAL_V6, ...config.exceptions];
  if (inRanges(address, local)) return [];
  const v6 = address.includes(':');
  return config.policies.filter((policy) => {
    if (!policy.enabled || !policy.hooks.includes('input')) return false;
    if (policy.ports !== undefined && (!policy.ports.protocols.includes('tcp') || !portsInclude(policy.ports.ports, port))) return false;
    const inside = policy.countries.some((cc) => inRanges(address, countries[cc]?.[v6 ? 'v6' : 'v4'] ?? []));
    return policy.kind === 'block' ? inside : !inside;
  });
}

function portsInclude(text: string, port: number): boolean {
  return text
    .split(/[\s,]+/)
    .filter((item) => item !== '')
    .some((item) => {
      const [from, to] = item.split('-').map(Number);
      return port >= from! && port <= (to ?? from!);
    });
}

/** What planning a host's GeoIP gives: a deployment to review, or the policies saved at once when there is no table to change. */
export interface GeoPlan {
  deployment?: DeploymentView;
  /** On OpenWrt: the UCI plan of the policies' sections. */
  uciPlan?: UciPlanView;
  saved?: true;
  /** hopdeck's own SSH connection comes from an address these policies would drop. */
  lockout?: { address: string; port: number; policies: string[] };
}

/** Whether a value sent to the API has the shape of a config; geoProblems() then checks its values. */
export function isGeoConfig(value: unknown): value is GeoIpConfig {
  const strings = (items: unknown) => Array.isArray(items) && items.every((item) => typeof item === 'string');
  if (typeof value !== 'object' || value === null) return false;
  const config = value as Record<string, unknown>;
  if (config['version'] !== 1 || (config['source'] !== 'rir' && config['source'] !== 'dbip') || !strings(config['exceptions']) || !Array.isArray(config['policies'])) return false;
  if (!GEO_REFRESH.includes(config['refresh'] as GeoRefresh)) return false;
  return config['policies'].every((item: unknown) => {
    if (typeof item !== 'object' || item === null) return false;
    const policy = item as Record<string, unknown>;
    const ports = policy['ports'] as Record<string, unknown> | undefined;
    return (
      typeof policy['id'] === 'string' &&
      typeof policy['name'] === 'string' &&
      typeof policy['enabled'] === 'boolean' &&
      (policy['kind'] === 'block' || policy['kind'] === 'allow') &&
      strings(policy['countries']) &&
      strings(policy['hooks']) &&
      (policy['hooks'] as string[]).every((hook) => hook === 'input' || hook === 'forward') &&
      strings(policy['interfaces']) &&
      (policy['zones'] === undefined || strings(policy['zones'])) &&
      strings(policy['ctStates']) &&
      (ports === undefined ||
        (typeof ports === 'object' && ports !== null && typeof ports['ports'] === 'string' && strings(ports['protocols']) && (ports['protocols'] as string[]).every((protocol) => protocol === 'tcp' || protocol === 'udp')))
    );
  });
}
