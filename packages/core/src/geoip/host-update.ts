// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { GEOIP_TABLE, type GeoIpConfig } from './config.ts';
import { dbipFile, RIR_FILES } from './data.ts';

/**
 * The timer on a host that refreshes its GeoIP table by itself, for hosts
 * that should not wait for the panel: a script hopdeck writes, which fetches
 * the countries' ranges, puts them into the table's sets in one transaction
 * and writes the table's file for boot. POSIX sh and awk, so that busybox
 * (Alpine) and mawk (Debian) run it; every number it prints is below 256.
 */

/** In sbin, so that SELinux labels it bin_t: a service run from a lib_t file may not write /etc. */
export const GEOIP_UPDATE_SCRIPT_PATH = '/usr/local/sbin/hopdeck-geoip-update';
export const GEOIP_UPDATE_CONF_PATH = '/etc/hopdeck/geoip/update.conf';
export const GEOIP_UPDATE_STATUS_PATH = '/var/lib/hopdeck/geoip/status';

export const GEOIP_UPDATE_SCRIPT = `#!/bin/sh
# hopdeck: GeoIP update. hopdeck wrote this file, and rewrites it with its
# GeoIP policies; see packages/core/src/geoip/host-update.ts in hopdeck.
# It fetches the countries' ranges, puts them into the sets of the GeoIP
# table in one transaction, and writes the table's file for boot.
set -u
# Its settings and where it leaves its status may be given, for tests.
conf=\${1:-${GEOIP_UPDATE_CONF_PATH}}
state=\${2:-$(dirname ${GEOIP_UPDATE_STATUS_PATH})}
umask 077
mkdir -p "$state"
version=
SOURCE=unknown

status() {
	{
		printf 'at=%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
		printf 'source=%s\\n' "$SOURCE"
		printf 'version=%s\\n' "$version"
		printf 'result=%s\\n' "$1"
		printf 'detail=%s\\n' "$(printf '%s' "$2" | tr '\\n' ' ')"
	} > "$state/status.new" && mv "$state/status.new" "$state/status"
	logger -t hopdeck-geoip "$1: $2" 2>/dev/null
	return 0
}
fail() {
	status error "$1"
	echo "hopdeck-geoip: $1" >&2
	exit 1
}

tmp=$(mktemp -d) || fail "no temporary directory"
trap 'rm -rf "$tmp"' EXIT
. "$conf" || fail "cannot read $conf"
status running "fetching the $SOURCE data"

fetch() {
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL --max-time 600 -o "$2" "$1"
	elif command -v wget >/dev/null 2>&1; then
		wget -q -T 600 -O "$2" "$1"
	else
		return 127
	fi
}
command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || fail "neither curl nor wget is installed"

if [ "$SOURCE" = rir ]; then
	: > "$tmp/data"
	for url in $RIR_FILES; do
		fetch "$url" "$tmp/file" || fail "fetching $url failed"
		fetch "$url.md5" "$tmp/file.md5" || fail "fetching $url.md5 failed"
		expected=$(grep -oE '[0-9a-fA-F]{32}' "$tmp/file.md5" | head -n 1 | tr 'A-F' 'a-f')
		actual=$(md5sum "$tmp/file" | cut -d' ' -f1)
		[ -n "$expected" ] && [ "$expected" = "$actual" ] || fail "$url does not match its .md5"
		cat "$tmp/file" >> "$tmp/data"
	done
	version=$(awk -F'|' '$6 ~ /^[0-9]+$/ && length($6) == 8 && $6 != "00000000" && $6 > m { m = $6 } END { print substr(m, 1, 4) "-" substr(m, 5, 2) "-" substr(m, 7, 2) }' "$tmp/data")
else
	y=$(date -u +%Y)
	m=$(date -u +%m | sed 's/^0//')
	this=$(printf '%04d-%02d' "$y" "$m")
	if [ "$m" -eq 1 ]; then before=$(printf '%04d-12' $((y - 1))); else before=$(printf '%04d-%02d' "$y" $((m - 1))); fi
	got=
	for month in "$this" "$before"; do
		if fetch "$(printf '%s' "$DBIP_URL" | sed "s/MONTH/$month/")" "$tmp/file.gz"; then
			got=$month
			break
		fi
	done
	[ -n "$got" ] || fail "DB-IP has no file for $this or $before"
	gzip -dc "$tmp/file.gz" > "$tmp/data" || fail "DB-IP's file does not unpack"
	version=$got
fi

# A family's ranges for a list of countries: "first-last" or "prefix/length", one a line.
ranges() {
	if [ "$SOURCE" = rir ]; then
		awk -F'|' -v fam="$1" -v cc=",$2," '$3 == fam && ($7 == "allocated" || $7 == "assigned") && index(cc, "," $2 ",") {
			if (fam == "ipv6") { print $4 "/" $5; next }
			if (split($4, o, ".") != 4) next
			e = ((o[1] * 256 + o[2]) * 256 + o[3]) * 256 + o[4] + $5 - 1
			printf "%s-%d.%d.%d.%d\\n", $4, int(e / 16777216) % 256, int(e / 65536) % 256, int(e / 256) % 256, e % 256
		}' "$tmp/data"
	else
		awk -F, -v fam="$1" -v cc=",$2," '{ sub(/\\r$/, "", $3) } index(cc, "," $3 ",") && ((fam == "ipv6") == (index($1, ":") > 0)) { print $1 "-" $2 }' "$tmp/data"
	fi
}

: > "$tmp/load.nft"
count=0
for set in $SETS; do
	name=$(echo "$set" | cut -d: -f1)
	family=$(echo "$set" | cut -d: -f2)
	countries=$(echo "$set" | cut -d: -f3)
	printf 'flush set inet %s %s\\n' "$TABLE" "$name" >> "$tmp/load.nft"
	ranges "$family" "$countries" > "$tmp/elements"
	if [ -s "$tmp/elements" ]; then
		printf 'add element inet %s %s {\\n' "$TABLE" "$name" >> "$tmp/load.nft"
		paste -s -d, "$tmp/elements" >> "$tmp/load.nft"
		printf '}\\n' >> "$tmp/load.nft"
	fi
	count=$((count + $(wc -l < "$tmp/elements")))
done
[ "$count" -gt 0 ] || fail "the data has no ranges for these countries"

# One transaction: the sets are never half filled. On its standard input: started by systemd under
# SELinux (RHEL), nft runs as iptables_t, which may not open files in /tmp, but may read one handed to it.
nft -f - < "$tmp/load.nft" 2> "$tmp/err" || fail "nft refused the new ranges: $(head -c 400 "$tmp/err")"

# The table's file for boot, as nft lists the table now; put back if nft then refuses the configuration.
nft -s list table inet "$TABLE" > "$tmp/table.nft" 2> "$tmp/err" || fail "listing the table failed: $(head -c 400 "$tmp/err")"
[ -f "$FILE" ] && cp -p "$FILE" "$tmp/old"
{ cat "$tmp/table.nft" > "$FILE"; } 2> "$tmp/err" || fail "writing $FILE failed: $(head -c 400 "$tmp/err")"
if ! nft -c -f "$MAIN" 2> "$tmp/err"; then
	[ -f "$tmp/old" ] && cat "$tmp/old" > "$FILE"
	fail "nft -c refused $MAIN with the new ranges, so $FILE is back as it was: $(head -c 400 "$tmp/err")"
fi
status ok "$count ranges"
`;

/**
 * The script's settings, shell variables it reads: the source, where the
 * table's file is and which main file includes it, and each set with its
 * family and countries.
 */
export function geoUpdateConf(config: GeoIpConfig, file: string, main: string): string {
  const sets = config.policies
    .filter((policy) => policy.enabled)
    .flatMap((policy) => [`${policy.id}_v4:ipv4:${policy.countries.join(',')}`, `${policy.id}_v6:ipv6:${policy.countries.join(',')}`]);
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  return [
    '# Written by hopdeck from its GeoIP policies; read by the GeoIP update.',
    `SOURCE=${config.source}`,
    `TABLE=${GEOIP_TABLE}`,
    `FILE=${quote(file)}`,
    `MAIN=${quote(main)}`,
    `RIR_FILES=${quote(RIR_FILES.join(' '))}`,
    `DBIP_URL=${quote(dbipFile('MONTH'))}`,
    `SETS=${quote(sets.join(' '))}`,
    '',
  ].join('\n');
}

/** The timer that refreshes the GeoIP table on the host itself: systemd's, or Alpine's daily periodic jobs. */
export interface GeoTimerStatus {
  installed: boolean;
  how?: 'systemd' | 'periodic';
  /** The script's last run. */
  last?: GeoUpdateStatus;
  /** Tools the script needs that the host lacks. */
  missing: string[];
}

/** A host's GeoIP as the tab shows it: the policies, the table, and how its refreshing goes. */
export interface GeoHostState {
  config: GeoIpConfig;
  tablePresent: boolean;
  /** The panel's last look at this host's data, in refresh mode panel. */
  auto?: { at: string; result: 'ok' | 'error' | 'skipped'; detail: string; version?: string };
  /** The timer on the host, in refresh mode host. */
  timer?: GeoTimerStatus;
  /** Why the timer could not be set up, or read. */
  timerError?: string;
}

/** What the script's last run left: when, which release, and how it went. */
export interface GeoUpdateStatus {
  at: string;
  source: string;
  version: string;
  result: 'ok' | 'error' | 'running';
  detail: string;
}

export function parseGeoUpdateStatus(text: string | undefined): GeoUpdateStatus | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  const fields = Object.fromEntries(
    text
      .split('\n')
      .map((line) => /^(\w+)=(.*)$/.exec(line))
      .flatMap((match) => (match === null ? [] : [[match[1]!, match[2]!] as const])),
  );
  if (fields['at'] === undefined || !['ok', 'error', 'running'].includes(fields['result'] ?? '')) return undefined;
  return { at: fields['at'], source: fields['source'] ?? '', version: fields['version'] ?? '', result: fields['result'] as GeoUpdateStatus['result'], detail: fields['detail'] ?? '' };
}
