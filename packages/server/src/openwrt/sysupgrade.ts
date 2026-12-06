// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { HostError } from '../hosts/errors.ts';
import { runAsRoot, type NftAccess } from '../hosts/privilege.ts';

/** The file of what OpenWrt keeps over a firmware upgrade besides its own configuration; LuCI edits it too. */
export const SYSUPGRADE_CONF = '/etc/sysupgrade.conf';

/** hopdeck's directory on OpenWrt: its include files, GeoIP's files and loader, its policies and history. */
export const KEPT_DIRECTORY = '/etc/hopdeck/';

const COMMENT = '# Added by hopdeck: its firewall files, GeoIP and history, which /etc/config/firewall points to.';

// The line once, as a line of its own, whether or not the file ends in a newline; nothing when it is there, with or without the slash.
const SCRIPT = `f="$1"
grep -qxE '[[:space:]]*/etc/hopdeck/?[[:space:]]*' "$f" 2>/dev/null && exit 0
{
	[ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ] && echo
	echo "$2"
	echo "$3"
} >> "$f"`;

/**
 * Has OpenWrt keep hopdeck's directory over a firmware upgrade: a
 * sysupgrade keeps only /etc/config and what /etc/sysupgrade.conf (and the
 * packages' lists) name, and the firewall's configuration points to files
 * in /etc/hopdeck. The same list makes a backup in LuCI take them too.
 */
export async function keepOverUpgrade(access: NftAccess): Promise<void> {
  const result = await runAsRoot(access, ['sh', '-c', SCRIPT, 'sh', SYSUPGRADE_CONF, COMMENT, KEPT_DIRECTORY]);
  if (result.exitCode !== 0) {
    throw new HostError('command-failed', `adding ${KEPT_DIRECTORY} to ${SYSUPGRADE_CONF}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
}
