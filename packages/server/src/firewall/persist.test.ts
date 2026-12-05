// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Deployments, readTable, type DeployTarget } from './deploy.ts';
import { parseFacts } from '../hosts/facts.ts';
import { fileContext, persistChange, persistenceStatus, planPersist, saveTable, tableSource, type PersistTarget } from './persist.ts';
import { DEBIAN_FACTS, FakeExecutor } from '../testing/fake-executor.ts';
import { hasAccount, hostTarget, testHost, type Account } from '../testing/test-host.ts';

describe('persistence without a host to save on', () => {
  it('saves nothing on OpenWrt, whose boot firewall comes from UCI', async () => {
    const executor = new FakeExecutor(() => new Error('must not run'));
    const facts = { ...parseFacts(DEBIAN_FACTS), platform: 'openwrt' as const };
    const target: PersistTarget = { kind: 'ssh', executor, access: { executor, nftPath: '/usr/sbin/nft', privilege: { kind: 'root' } }, facts };
    const status = await persistenceStatus(target);
    expect(status.problem).toMatchObject({ code: 'persistence-unavailable', detail: expect.stringContaining('UCI') });
    expect((await planPersist(target, [])).plan.problem).toMatchObject({ code: 'persistence-unavailable' });
    expect(executor.calls).toEqual([]);
  });
});

/** Where each system keeps the configuration its firewall service loads at boot. */
const MAIN_CONFIG: Record<string, string> = { debian: '/etc/nftables.conf', alma: '/etc/sysconfig/nftables.conf', alpine: '/etc/nftables.nft' };

/** A table as people write one: a variable on top, comments, a set. */
const WRITTEN = `
# Added by hopdeck's tests.
define HD_PORT = 2222
table inet hopdeck_vars {
	comment "managed by hopdeck"
	set seen {
		type ipv4_addr
		flags timeout
		elements = { 192.0.2.1 }
	}

	chain input {
		# kept as written
		tcp dport $HD_PORT accept
		tcp dport 80 drop
	}
}
`;

describe.skipIf(testHost?.platform !== 'linux')('persistence on the test host', { timeout: 120_000 }, () => {
  let root: PersistTarget & { deploy: DeployTarget };
  let original: string | undefined;
  const systemd = testHost?.init === 'systemd';
  const main = MAIN_CONFIG[testHost?.system.replace(/\d+$/, '') ?? ''] ?? '';
  // As HostManager wires it: planned with the change, saved once it is kept.
  const deployments = new Deployments({
    seconds: 30,
    fileContext: (_target, family, name, shown) => fileContext(root, family, name, shown),
    planPersist: (_target, inputs) => planPersist(root, inputs),
    afterConfirm: (_view, _target, persist) => persistChange(root, persist.inputs, persist.basis!, persist.choices),
  });

  const connect = async (account: Account) => {
    const deploy = await hostTarget(account, await mkdtemp(`${tmpdir()}/hopdeck-persist-`));
    return { kind: 'ssh' as const, executor: deploy.executor, access: deploy.access, facts: deploy.facts, deploy };
  };
  const sh = async (script: string, ...args: string[]) => (await root.executor.exec(['sh', '-c', script, 'sh', ...args])).stdout;
  const read = (path = main) => sh('cat "$1"', path);
  // What the machine does at boot: its firewall service loads the main configuration again.
  const reload = async () => {
    const done = await root.executor.exec(systemd ? ['systemctl', 'restart', 'nftables.service'] : ['rc-service', 'nftables', 'restart']);
    if (done.exitCode !== 0) throw new Error(`the firewall service did not start: ${done.stderr}${await sh('journalctl -u nftables -n 20 --no-pager 2>/dev/null || true')}`);
  };
  const live = async (name: string) => (await readTable(root.access, 'inet', name))?.text;
  const plan = (changes: Parameters<Deployments['prepare']>[1]) => deployments.prepare(root.deploy, changes);
  const keep = async (planned: Awaited<ReturnType<typeof plan>>, choices = {}) => {
    expect(planned.validation).toEqual({ ok: true, message: '' });
    await deployments.apply(planned.id, root.deploy);
    return deployments.confirm(planned.id, root.deploy, choices);
  };
  const replace = async (name: string, edit: (text: string) => string) => {
    const text = (await live(name))!;
    return plan([{ kind: 'replace', family: 'inet', table: name, definition: edit(text) }]);
  };

  beforeAll(async () => {
    root = await connect('root');
    original = await read();
    await sh('printf "%s" "$2" >> "$1"', main, WRITTEN);
    await reload();
  });

  afterAll(async () => {
    // Put the test host back as it was.
    if (original !== undefined) await sh('printf "%s" "$2" > "$1"', main, original);
    await sh('rm -f /etc/nftables.d/inet-hopdeck_*.nft; rm -rf /var/lib/hopdeck/firewall/backups');
    await reload().catch(() => undefined);
  });

  it('finds the configuration that loads at boot, and where its tables are', async () => {
    const status = await persistenceStatus(root);
    expect(status).toMatchObject(systemd ? { mainConfig: main, source: 'service', serviceEnabled: true } : { mainConfig: main, source: 'guess' });
    expect(status.newTables).toEqual(main === '/etc/nftables.nft' ? { kind: 'directory', directory: '/etc/nftables.d' } : { kind: 'main' });
    expect(status.tables.find((table) => table.name === 'hopdeck_vars')).toMatchObject({ file: main, state: 'saved', line: expect.any(Number) });
  });

  it('changes a table where its file defines it, keeping the variables and comments', async () => {
    const before = await read();
    const planned = await replace('hopdeck_vars', (text) => text.replace('tcp dport 80 drop', 'tcp dport 80 reject'));
    expect(planned.persist?.tables).toEqual([expect.objectContaining({ how: 'in-place', file: main })]);
    const kept = await keep(planned);
    expect(kept.persisted).toMatchObject({ written: [main], skipped: [], backups: [expect.stringMatching(/^\/var\/lib\/hopdeck\/firewall\/backups\/\d{8}-\d{6}\/etc\//)] });
    expect(await read()).toBe(before.replace('tcp dport 80 drop', 'tcp dport 80 reject'));
    await reload();
    expect(await live('hopdeck_vars')).toContain('tcp dport 80 reject');
    expect((await persistenceStatus(root)).tables.find((table) => table.name === 'hopdeck_vars')?.state).toBe('saved');
  });

  it('shows the rules as the file writes them, and changes one written with a variable, keeping it', async () => {
    const source = await tableSource(root, 'inet', 'hopdeck_vars');
    expect(source).toMatchObject({ file: main, variables: [expect.objectContaining({ name: 'HD_PORT', value: '2222' })] });
    expect(source?.rules?.['input']).toEqual(['tcp dport $HD_PORT accept', 'tcp dport 80 reject']);

    // As the editor sends it: the rules as shown, one of them changed, still with its variable.
    const text = (await live('hopdeck_vars'))!;
    const shown = text.replace('tcp dport 2222 accept', 'tcp dport $HD_PORT accept');
    const definition = shown.replace('tcp dport 80 reject', 'tcp dport $HD_PORT drop');
    const planned = await deployments.prepare(root.deploy, [{ kind: 'replace', family: 'inet', table: 'hopdeck_vars', definition, base: shown }]);
    expect(planned.tables[0]).toMatchObject({ defines: ['define HD_PORT = 2222'], inPlace: { replaced: 1, added: 0, removed: 0 } });
    // Against the rules as shown, only the changed one differs.
    expect(planned.tables[0]!.diff.filter((line) => line.kind !== 'same').map((line) => `${line.kind} ${line.text.trim()}`)).toEqual(['add tcp dport $HD_PORT drop', 'remove tcp dport 80 reject']);
    const before = await read();
    await keep(planned);
    expect(await read()).toBe(before.replace('tcp dport 80 reject', 'tcp dport $HD_PORT drop'));
    expect(await live('hopdeck_vars')).toContain('tcp dport 2222 drop');

    // Put it back for what follows.
    const back = (await live('hopdeck_vars'))!.replace('tcp dport 2222 drop', 'tcp dport 80 reject');
    await keep(await deployments.prepare(root.deploy, [{ kind: 'replace', family: 'inet', table: 'hopdeck_vars', definition: back }]));
    expect(await read()).toBe(before);
  });

  it('keeps elements other tools add out of the file, and writes those hopdeck adds into its elements', async () => {
    // As fail2ban or a rule with "update @set" would: an element the file does not have.
    await sh('nft add element inet hopdeck_vars seen "{ 198.51.100.9 timeout 1h }"');
    const kept = await keep(await plan([{ kind: 'elements', family: 'inet', table: 'hopdeck_vars', set: 'seen', setKind: 'set', add: ['203.0.113.5'], remove: [] }]));
    expect(kept.persist?.tables).toEqual([expect.objectContaining({ how: 'in-place' })]);
    const text = await read();
    expect(text).toContain('elements = { 192.0.2.1, 203.0.113.5 }');
    expect(text).not.toContain('198.51.100.9');
  });

  it('stops when the file says other than the live table, and writes it whole when asked', async () => {
    await sh('nft add rule inet hopdeck_vars input tcp dport 8080 accept');
    const planned = await replace('hopdeck_vars', (text) => text.replace('tcp dport 80 reject', 'tcp dport 80 drop'));
    const [table] = planned.persist!.tables;
    expect(table).toMatchObject({ how: 'none', choice: { reason: 'differs' } });
    expect(table!.choice!.differences!.some((line) => line.kind === 'add' && line.text.includes('8080'))).toBe(true);

    const skipped = await keep(planned, {});
    expect(skipped.persisted).toMatchObject({ written: [], skipped: ['inet hopdeck_vars'] });
    expect(await read()).not.toContain('8080');

    const whole = await keep(await replace('hopdeck_vars', (text) => text.replace('tcp dport 80 drop', 'tcp dport 80 reject')), { 'inet hopdeck_vars': 'whole' });
    expect(whole.persisted).toMatchObject({ written: [main] });
    const text = await read();
    expect(text).toContain('tcp dport 8080 accept');
    expect(text).toContain('define HD_PORT = 2222');
    // In this table the value now stands where the variable did.
    expect(text).toContain('tcp dport 2222 accept');
    await reload();
    expect(await live('hopdeck_vars')).toContain('tcp dport 8080 accept');
  });

  it('puts a new table where new tables go, and takes a deleted one out', async () => {
    const created = await keep(await plan([{ kind: 'replace', family: 'inet', table: 'hopdeck_new', definition: 'table inet hopdeck_new {\n\tchain c {\n\t}\n}\n' }]));
    const directory = main === '/etc/nftables.nft';
    const file = directory ? '/etc/nftables.d/inet-hopdeck_new.nft' : main;
    expect(created.persist?.tables).toEqual([expect.objectContaining({ how: directory ? 'new-file' : 'append', file })]);
    expect(await read(file)).toContain('table inet hopdeck_new {\n\tcomment "managed by hopdeck"\n');
    await reload();
    expect(await live('hopdeck_new')).toBeDefined();

    const deleted = await keep(await plan([{ kind: 'delete', family: 'inet', table: 'hopdeck_new' }]));
    expect(deleted.persisted).toMatchObject(directory ? { removed: [file] } : { written: [main] });
    expect(await sh('cat "$1" 2>/dev/null || true', file)).not.toContain('hopdeck_new');
    await reload();
    expect(await live('hopdeck_new')).toBeUndefined();
  });

  it('never writes the tables of other tools, which live only in the kernel', async () => {
    await sh('nft add table inet f2b-table; nft add chain inet f2b-table f2b-chain');
    const kept = await keep(await replace('hopdeck_vars', (text) => text.replace('tcp dport 80 reject', 'tcp dport 80 drop')));
    expect(kept.persisted?.written).toEqual([main]);
    expect(await read()).not.toContain('f2b');
    expect((await persistenceStatus(root)).tables.map((table) => table.name)).not.toContain('f2b-table');
  });

  it('saves a table as it is live from "After a reboot"', async () => {
    await sh('nft add rule inet hopdeck_vars input tcp dport 9090 accept');
    expect((await persistenceStatus(root)).tables.find((table) => table.name === 'hopdeck_vars')?.state).toBe('differs');
    expect(await saveTable(root, 'inet', 'hopdeck_vars')).toMatchObject({ written: [main] });
    expect(await read()).toContain('tcp dport 9090 accept');
    expect((await persistenceStatus(root)).tables.find((table) => table.name === 'hopdeck_vars')?.state).toBe('saved');
  });

  it.skipIf(!hasAccount('nopass'))('says why nothing can be saved when sudo allows only nft', async () => {
    const nopass = await connect('nopass');
    const status = await persistenceStatus(nopass);
    expect(status.problem).toMatchObject({ code: 'persistence-unavailable', detail: expect.stringContaining('sudo allows only nft') });
  });
});

describe.skipIf(testHost?.platform !== 'openwrt')('persistence on the OpenWrt test host', { timeout: 60_000 }, () => {
  it('saves nothing, since UCI decides what loads at boot', async () => {
    const deploy = await hostTarget('root', await mkdtemp(`${tmpdir()}/hopdeck-persist-`));
    const status = await persistenceStatus({ kind: 'ssh', executor: deploy.executor, access: deploy.access, facts: deploy.facts });
    expect(status.problem).toMatchObject({ code: 'persistence-unavailable', detail: expect.stringContaining('UCI') });
  });
});
