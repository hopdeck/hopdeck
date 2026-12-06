// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { parseGeoConfig, type GeoIpConfig, type Platform } from '@hopdeck/core';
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
