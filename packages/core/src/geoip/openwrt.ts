// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { INCLUDE_DIRECTORY } from '../openwrt/firewall.ts';
import { previewUci, sectionChanges, typeOrder } from '../openwrt/uci-edit.ts';
import type { UciChange, UciConfig, UciValue } from '../openwrt/uci.ts';
import { LOCAL_V4, LOCAL_V6, type GeoIpConfig, type GeoPolicy } from './config.ts';
import { setRanges, type CountryRanges } from './data.ts';

/**
 * GeoIP on OpenWrt, through UCI as everything there, so LuCI shows it: for
 * each policy an IP set for each family, and traffic rules that drop what
 * comes from it (or, for "only from", what does not), in the zones the
 * policy is for, first among the rules. fw4's rules see new connections
 * only: it lets what belongs to one through before them.
 *
 * fw4 declares the sets empty; their networks are loaded apart, from a file
 * of each set's, in chunks. fw4 could read them itself (`loadfile`), but it
 * puts them into its whole ruleset as text, which nft parses in one go: a
 * large country does not fit in a router of 128 MB that way. fw4's reload
 * keeps what a set has and leaves sets the configuration no longer has, so
 * each version of a set's networks is a set of its own name, geo_p1_v4_3
 * from geo_p1_v4.3.txt. hopdeck fills a new one before the change that
 * points the rules to it is applied, so the switch is one transaction, and
 * a configuration rolled back by rpcd names the set before, which still
 * has the networks before. The loader script (GEOIP_LOADER), which fw4 runs
 * after it loads, fills sets fw4 made anew: at boot, after a restart. hopdeck
 * removes the sets nothing names any more (unusedGeoSets).
 */

/** hopdeck's GeoIP sections are named hopdeck_geo_...; nothing else of the configuration is touched. */
export const GEOIP_SECTION_PREFIX = 'hopdeck_geo_';

/** A set's file of networks, one version each: /etc/hopdeck/fw4/geo_p1_v4.3.txt for the set geo_p1_v4_3. */
export function geoSetFile(set: string, version: number): string {
  return `${INCLUDE_DIRECTORY}/${set}.${version}.txt`;
}

/** The file of a GeoIP set, by its name: geo_p1_v4_3 has /etc/hopdeck/fw4/geo_p1_v4.3.txt. */
export function geoSetFileOf(name: unknown): string | undefined {
  if (typeof name !== 'string' || !GEOIP_SET_NAME.test(name)) return undefined;
  const at = name.lastIndexOf('_');
  return geoSetFile(name.slice(0, at), Number(name.slice(at + 1)));
}

/** The script that fills the GeoIP sets in fw4's table; fw4 runs it after each start and reload, hopdeck before it applies. */
export const GEOIP_LOADER = `${INCLUDE_DIRECTORY}/geo-load.sh`;

/** The include section that has fw4 run the loader. */
export const GEOIP_LOADER_SECTION = `${GEOIP_SECTION_PREFIX}load`;

/**
 * The loader: for each of hopdeck's GeoIP sets in fw4's table that it has not
 * filled since fw4 made it (by its handle), the set is emptied and its file
 * added, a thousand networks to a transaction, which a small router's
 * memory takes. Busybox sh and awk; nft reads the commands on stdin.
 */
export const GEOIP_LOADER_SCRIPT = `#!/bin/sh
# Added by hopdeck: fills its GeoIP sets in fw4's table from their files,
# /etc/hopdeck/fw4/geo_p1_v4.3.txt into the set geo_p1_v4_3, a thousand
# networks at a time. fw4 runs it after each start and reload; a set filled
# since fw4 made it (the same handle) is left as it is.
dir=${INCLUDE_DIRECTORY}
state=/var/run/hopdeck-geoip.loaded
touch "$state"
failed=0
sets=$(nft -t -a list sets inet 2>/dev/null | awk '
	$1 == "table" { fw4 = ($2 == "inet" && $3 == "fw4") }
	fw4 && $1 == "set" && $2 ~ /^geo_[a-z0-9]+_v[46]_[0-9]+$/ { print $2 ":" $NF }')
for entry in $sets; do
	name=\${entry%:*}
	handle=\${entry#*:}
	grep -qx "$name $handle" "$state" && continue
	file="$dir/\${name%_*}.\${name##*_}.txt"
	if [ ! -f "$file" ]; then
		echo "hopdeck GeoIP: no file $file for the set $name" >&2
		failed=1
		continue
	fi
	if echo "flush set inet fw4 $name" | nft -f - && awk -v set="$name" '
		NF { list = list (count ? ", " : "") $1; count++ }
		count == 1000 { print "add element inet fw4 " set " { " list " }"; list = ""; count = 0 }
		END { if (count) print "add element inet fw4 " set " { " list " }" }' "$file" | {
			ok=0
			while read -r command; do echo "$command" | nft -f - || { ok=1; break; }; done
			exit $ok
		}; then
		grep -v "^$name " "$state" > "$state.new"
		echo "$name $handle" >> "$state.new"
		mv -f "$state.new" "$state"
	else
		echo "hopdeck GeoIP: the set $name could not be filled from $file" >&2
		failed=1
	fi
done
exit $failed
`;

/** The names of hopdeck's GeoIP sets in fw4's table. */
export const GEOIP_SET_NAME = /^geo_[a-z0-9]{1,8}_v[46]_\d{1,6}$/;

/** hopdeck's GeoIP sets that are in the kernel but that no ipset section of the configuration names, for hopdeck to remove. */
export function unusedGeoSets(config: UciConfig, inKernel: readonly string[]): string[] {
  const named = new Set(config.sections.filter((section) => section.type === 'ipset').map((section) => section.options['name']));
  return inKernel.filter((name) => GEOIP_SET_NAME.test(name) && !named.has(name));
}

/** The version of a set's file, if it is one. */
export function geoSetFileVersion(path: string | undefined): number | undefined {
  const match = /^\/etc\/hopdeck\/fw4\/geo_[a-z0-9]{1,8}_v[46]\.(\d{1,6})\.txt$/.exec(path ?? '');
  return match === null ? undefined : Number(match[1]);
}

interface Wanted {
  type: 'ipset' | 'rule' | 'include';
  values: Record<string, UciValue>;
}

/**
 * The changes that make the configuration have exactly the policies'
 * sections, and the files they need. `files` are the current files of the
 * sets, by path: a set whose networks are the same keeps its file, one whose
 * networks changed gets the next version, so that a rollback brings the old
 * one back with the rest of UCI.
 */
export function geoUciChanges(
  config: UciConfig,
  geo: GeoIpConfig,
  countries: Readonly<Record<string, CountryRanges>>,
  files: ReadonlyMap<string, string>,
): { changes: UciChange[]; files: { path: string; content: string }[] } {
  const wanted = new Map<string, Wanted>();
  const written: { path: string; content: string }[] = [];
  const current = new Map(config.sections.filter((section) => section.name.startsWith(GEOIP_SECTION_PREFIX)).map((section) => [section.name, section]));

  for (const policy of geo.policies.filter((candidate) => candidate.enabled)) {
    for (const family of ['v4', 'v6'] as const) {
      const base = `geo_${policy.id}_${family}`;
      const section = `${GEOIP_SECTION_PREFIX}${policy.id}_${family}`;
      const local = family === 'v4' ? LOCAL_V4 : LOCAL_V6;
      const exceptions = [...local, ...geo.exceptions.filter((item) => item.includes(':') === (family === 'v6'))];
      const ranges = policy.countries.flatMap((cc) => countries[cc]?.[family] ?? []);
      // What is never blocked: out of the sets that block, into those that let in.
      const networks = policy.kind === 'block' ? setRanges(ranges, { minus: exceptions }) : setRanges(ranges, { plus: exceptions });
      const content = networks.length === 0 ? '' : `${networks.join('\n')}\n`;
      const before = geoSetFileOf(current.get(section)?.options['name']);
      const path = before !== undefined && files.get(before) === content ? before : geoSetFile(base, (geoSetFileVersion(before) ?? 0) + 1);
      if (path !== before) written.push({ path, content });
      const set = `${base}_${geoSetFileVersion(path)!}`;
      wanted.set(section, {
        type: 'ipset',
        values: { name: set, comment: `hopdeck GeoIP: ${policy.name || policy.id}`, family: family === 'v4' ? 'ipv4' : 'ipv6', match: ['src_net'] },
      });
      for (const hook of policy.hooks) {
        for (const zone of policy.zones !== undefined && policy.zones.length > 0 ? policy.zones : ['wan']) {
          wanted.set(`${GEOIP_SECTION_PREFIX}${policy.id}_${hook === 'input' ? 'in' : 'fwd'}_${zone}_${family}`, { type: 'rule', values: ruleValues(policy, set, family, hook, zone) });
        }
      }
    }
  }

  // fw4 runs the loader after it loads, for sets it made anew.
  if (wanted.size > 0) wanted.set(GEOIP_LOADER_SECTION, { type: 'include', values: { type: 'script', path: GEOIP_LOADER } });

  const changes: UciChange[] = [];
  for (const name of current.keys()) if (!wanted.has(name)) changes.push({ kind: 'delete', section: name });
  for (const [name, want] of wanted) {
    const section = current.get(name);
    if (section === undefined) changes.push({ kind: 'add', type: want.type, name, values: want.values });
    else changes.push(...sectionChanges(section, want.type, want.values, ''));
  }
  // The policies' rules first, before rules that might accept what they drop.
  const preview = previewUci(config, changes);
  const rules = preview.sections.filter((section) => section.type === 'rule').map((section) => section.name);
  const ours = rules.filter((name) => name.startsWith(GEOIP_SECTION_PREFIX));
  const order = [...ours, ...rules.filter((name) => !name.startsWith(GEOIP_SECTION_PREFIX))];
  if (order.some((name, index) => name !== rules[index])) changes.push(typeOrder(preview, 'rule', order));
  return { changes, files: written };
}

/** A rule that drops new connections from (or, for "only from", not from) a set, for one hook, zone and family. */
function ruleValues(policy: GeoPolicy, set: string, family: 'v4' | 'v6', hook: 'input' | 'forward', zone: string): Record<string, UciValue> {
  const label = `${policy.name || policy.id} (${hook === 'input' ? 'to the router' : 'forwarded'}, ${zone}, IPv${family === 'v4' ? 4 : 6})`;
  return {
    name: `GeoIP: ${label}`,
    src: zone,
    ...(hook === 'forward' && { dest: '*' }),
    family: family === 'v4' ? 'ipv4' : 'ipv6',
    // Without a protocol, fw4 would match the set for TCP and UDP alone.
    proto: policy.ports === undefined ? ['all'] : policy.ports.protocols,
    ...(policy.ports !== undefined && { dest_port: policy.ports.ports.split(/[\s,]+/).filter((port) => port !== '').join(' ') }),
    ipset: `${policy.kind === 'allow' ? '!' : ''}${set}`,
    target: 'DROP',
  };
}
