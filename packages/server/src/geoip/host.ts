// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import {
  GEOIP_UPDATE_CONF_PATH,
  GEOIP_UPDATE_SCRIPT,
  GEOIP_UPDATE_SCRIPT_PATH,
  GEOIP_UPDATE_STATUS_PATH,
  geoUpdateConf,
  parseGeoConfig,
  parseGeoUpdateStatus,
  type GeoIpConfig,
  type GeoTimerStatus,
  type Platform,
} from '@hopdeck/core';
import { HostError } from '../hosts/errors.ts';
import { runAsRoot, type NftAccess } from '../hosts/privilege.ts';
import { copyAsRoot } from '../hosts/staging.ts';

/**
 * A host's GeoIP policies, kept on the host itself, as its history is, so
 * every admin's panel sees the same: /etc/hopdeck/geoip.json, root's alone.
 */

export interface GeoHostTarget {
  executor: NftAccess['executor'];
  access: NftAccess;
  platform: Platform;
}

export function geoConfigFile(platform: Platform): string {
  return `${platform.configDir}/geoip.json`;
}

/** The host's policies; an empty config where it has none yet. */
export async function readGeoConfig(target: GeoHostTarget): Promise<GeoIpConfig> {
  const file = geoConfigFile(target.platform);
  const read = await runAsRoot(target.access, ['sh', '-c', 'test -e "$1" || exit 3; cat "$1"', 'sh', file]);
  if (read.exitCode === 3) return parseGeoConfig(undefined);
  if (read.exitCode !== 0) throw new HostError('command-failed', read.stderr.trim() || `reading ${file} failed with code ${read.exitCode}`);
  return parseGeoConfig(read.stdout);
}

export async function writeGeoConfig(target: GeoHostTarget, config: GeoIpConfig): Promise<void> {
  await copyAsRoot(target, `${JSON.stringify(config, null, 2)}\n`, geoConfigFile(target.platform));
}

/** Where the login hopdeck uses comes from, as the host sees it: what a policy must not cut. Undefined without SSH. */
export async function sshClient(executor: NftAccess['executor']): Promise<{ address: string; port: number } | undefined> {
  const shown = await executor.exec(['sh', '-c', 'echo "$SSH_CONNECTION"']).catch(() => undefined);
  const [address, , , port] = shown?.stdout.trim().split(/\s+/) ?? [];
  if (address === undefined || address === '' || port === undefined) return undefined;
  // An IPv4 client of an IPv6 socket shows as ::ffff:192.0.2.1.
  return { address: address.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1'), port: Number(port) };
}

const SYSTEMD_SERVICE = '/etc/systemd/system/hopdeck-geoip.service';
const SYSTEMD_TIMER = '/etc/systemd/system/hopdeck-geoip.timer';
const PERIODIC_JOB = '/etc/periodic/daily/hopdeck-geoip';

const SERVICE_UNIT = `# Written by hopdeck: refreshes its GeoIP table with the countries' latest ranges.
[Unit]
Description=hopdeck GeoIP update
Wants=network-online.target
After=network-online.target nftables.service

[Service]
Type=oneshot
ExecStart=${GEOIP_UPDATE_SCRIPT_PATH}
`;

const TIMER_UNIT = `# Written by hopdeck: runs its GeoIP update daily.
[Unit]
Description=hopdeck GeoIP update, daily

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
`;

/** Installs or updates the timer with the policies' sets; `place` is where the table's file is and the main file that includes it. */
export async function installGeoTimer(target: GeoHostTarget & { systemd: boolean }, config: GeoIpConfig, place: { file: string; main: string }): Promise<void> {
  const status = await geoTimerStatus(target);
  if (status.missing.length > 0) throw new HostError('command-failed', `the GeoIP update needs ${status.missing.join(', ')} on the host`);
  await copyAsRoot(target, GEOIP_UPDATE_SCRIPT, GEOIP_UPDATE_SCRIPT_PATH, '755');
  await copyAsRoot(target, geoUpdateConf(config, place.file, place.main), GEOIP_UPDATE_CONF_PATH, '600');
  // Under SELinux, each file gets the label its place calls for (the script bin_t), whatever it was copied from.
  await runAsRoot(target.access, ['sh', '-c', 'command -v restorecon >/dev/null 2>&1 || exit 0; restorecon "$@"', 'sh', GEOIP_UPDATE_SCRIPT_PATH, GEOIP_UPDATE_CONF_PATH]);
  if (target.systemd) {
    await copyAsRoot(target, SERVICE_UNIT, SYSTEMD_SERVICE, '644');
    await copyAsRoot(target, TIMER_UNIT, SYSTEMD_TIMER, '644');
    const enabled = await runAsRoot(target.access, ['sh', '-c', 'systemctl daemon-reload && systemctl enable --now hopdeck-geoip.timer']);
    if (enabled.exitCode !== 0) throw new HostError('command-failed', enabled.stderr.trim() || 'enabling hopdeck-geoip.timer failed');
    return;
  }
  const periodic = await runAsRoot(target.access, ['test', '-d', '/etc/periodic/daily']);
  if (periodic.exitCode !== 0) throw new HostError('command-failed', 'the host has neither systemd nor /etc/periodic/daily to run the GeoIP update daily');
  await copyAsRoot(target, `#!/bin/sh\n# Written by hopdeck: its GeoIP update, daily.\nexec ${GEOIP_UPDATE_SCRIPT_PATH}\n`, PERIODIC_JOB, '755');
}

/** Takes the timer away, its script and settings with it; the status of its last run stays. */
export async function removeGeoTimer(target: GeoHostTarget & { systemd: boolean }): Promise<void> {
  const script = [
    target.systemd ? 'systemctl disable --now hopdeck-geoip.timer >/dev/null 2>&1; rm -f "$1" "$2"; systemctl daemon-reload' : 'true',
    'rm -f "$3" "$4" "$5"',
  ].join('; ');
  const removed = await runAsRoot(target.access, ['sh', '-c', script, 'sh', SYSTEMD_SERVICE, SYSTEMD_TIMER, PERIODIC_JOB, GEOIP_UPDATE_SCRIPT_PATH, GEOIP_UPDATE_CONF_PATH]);
  if (removed.exitCode !== 0) throw new HostError('command-failed', removed.stderr.trim());
}

/** Whether the timer is there, how it runs, how its last run went, and what the host lacks for it. */
export async function geoTimerStatus(target: GeoHostTarget & { systemd: boolean }): Promise<GeoTimerStatus> {
  const script = [
    'for f in "$@"; do [ -e "$f" ] && echo "have $f"; done',
    '(command -v curl || command -v wget) >/dev/null 2>&1 || echo "missing curl or wget"',
    'for t in gzip md5sum awk paste; do command -v "$t" >/dev/null 2>&1 || echo "missing $t"; done',
    `[ -f ${GEOIP_UPDATE_STATUS_PATH} ] && sed 's/^/status /' ${GEOIP_UPDATE_STATUS_PATH}`,
    'true',
  ].join('\n');
  const read = await runAsRoot(target.access, ['sh', '-c', script, 'sh', SYSTEMD_TIMER, PERIODIC_JOB, GEOIP_UPDATE_SCRIPT_PATH]);
  if (read.exitCode !== 0) throw new HostError('command-failed', read.stderr.trim());
  const lines = read.stdout.split('\n');
  const have = (path: string) => lines.includes(`have ${path}`);
  const last = parseGeoUpdateStatus(lines.flatMap((line) => (line.startsWith('status ') ? [line.slice(7)] : [])).join('\n'));
  const how = have(SYSTEMD_TIMER) ? 'systemd' : have(PERIODIC_JOB) ? 'periodic' : undefined;
  return {
    installed: have(GEOIP_UPDATE_SCRIPT_PATH) && how !== undefined,
    ...(how !== undefined && { how }),
    ...(last !== undefined && { last }),
    missing: lines.flatMap((line) => (line.startsWith('missing ') ? [line.slice(8)] : [])),
  };
}

/**
 * Starts the update now, as the timer would, in the background: fetching
 * the registries takes longer than a command may. Its status says
 * "running" until it is done.
 */
export async function runGeoTimer(target: GeoHostTarget & { systemd: boolean }): Promise<GeoTimerStatus> {
  const started = target.systemd
    ? await runAsRoot(target.access, ['systemctl', 'start', '--no-block', 'hopdeck-geoip.service'])
    : await runAsRoot(target.access, ['sh', '-c', 'setsid "$1" </dev/null >/dev/null 2>&1 &', 'sh', GEOIP_UPDATE_SCRIPT_PATH]);
  if (started.exitCode !== 0) throw new HostError('command-failed', started.stderr.trim() || 'starting the GeoIP update failed');
  // Long enough for the script to say it runs.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return geoTimerStatus(target);
}
