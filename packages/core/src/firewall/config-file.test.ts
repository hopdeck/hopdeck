// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { describe, expect, it } from 'vitest';
import { withManagedComment } from './changes.ts';
import {
  appendTable,
  definesBefore,
  dormantCopy,
  editElementsInFile,
  editTableInFile,
  fileRules,
  findTableInConfig,
  includesOf,
  oneLine,
  NftSyntaxError,
  ownLinesMatch,
  parseNft,
  removeTableFromFile,
  replaceTableInFile,
  tableOf,
  variablesOf,
  type ConfigFile,
  type NftStatement,
} from './config-file.ts';

/** A boot configuration as people write one: variables on top, comments, a table of another tool. */
const FILE = `#!/usr/sbin/nft -f

define WAN = "eth0"
define LAN = 192.168.1.0/24
define SSH_PORTS = { 22, 2222 }

table inet filter {
	set blocked {
		type ipv4_addr
		flags interval
		elements = { 203.0.113.0/24 }
	}

	chain input {
		type filter hook input priority 0; policy drop;

		# Loopback and what we started.
		iif lo accept
		ct state established,related accept

		# SSH from the LAN only.
		iifname $WAN tcp dport $SSH_PORTS drop
		ip saddr $LAN tcp dport $SSH_PORTS accept # admins
		ip saddr @blocked drop
	}

	chain forward {
		type filter hook forward priority 0; policy drop;
	}
}

table inet other {
	chain x {
	}
}
`;

/** The same table as nft lists it: variables replaced by their values, comments gone. */
const LISTED = `table inet filter {
	set blocked {
		type ipv4_addr
		flags interval
		elements = { 203.0.113.0/24 }
	}

	chain input {
		type filter hook input priority filter; policy drop;
		iif "lo" accept
		ct state established,related accept
		iifname "eth0" tcp dport { 22, 2222 } drop
		ip saddr 192.168.1.0/24 tcp dport { 22, 2222 } accept
		ip saddr @blocked drop
	}

	chain forward {
		type filter hook forward priority filter; policy drop;
	}
}
`;

const filterOf = (text: string): NftStatement => parseNft(text).find((statement) => tableOf(text, statement)?.name === 'filter')!;
const edit = (after: string, text = FILE) => editTableInFile(text, filterOf(text), 'inet', 'filter', LISTED, after);

describe('parseNft', () => {
  it('reads statements and blocks as nft does: strings, comments, anonymous sets, continuations', () => {
    const text = 'define X = { 1, 2 } # two\ntable ip t { chain c { tcp dport { 22,\n 80 } accept; meta mark set 1 \\\n counter\n comment "}" }\n}\n';
    const statements = parseNft(text);
    expect(statements.map((statement) => statement.text.split('\n')[0])).toEqual(['define X = { 1, 2 }', 'table ip t { chain c { tcp dport { 22,']);
    const chain = statements[1]!.block!.body[0]!;
    expect(chain.block!.body.map((statement) => statement.text)).toEqual(['tcp dport { 22,\n 80 } accept', 'meta mark set 1 \\\n counter', 'comment "}"']);
    expect(tableOf(text, statements[1]!)).toEqual({ family: 'ip', name: 't' });
  });

  it('says where braces or quotes do not match', () => {
    expect(() => parseNft('table inet t {\n\tchain c {\n')).toThrow(NftSyntaxError);
    expect(() => parseNft('}\n')).toThrow(/line 1/);
    expect(() => parseNft('table inet t { comment "x }\n')).toThrow(/string/);
  });

  it('finds includes and the tables a file defines', () => {
    const text = '#!/usr/sbin/nft -f\nflush ruleset\ninclude "/etc/nftables.d/*.nft"\ntable filter {\n}\nadd table inet "my table" { }\n';
    const statements = parseNft(text);
    expect(includesOf(text, statements).map((include) => include.path)).toEqual(['/etc/nftables.d/*.nft']);
    expect(statements.map((statement) => tableOf(text, statement))).toEqual([undefined, undefined, { family: 'ip', name: 'filter' }, { family: 'inet', name: 'my table' }]);
  });
});

/** A configuration of files, the first including the others. */
function config(main: string, ...included: { path: string; text: string }[]): ConfigFile {
  const file = (path: string, text: string): ConfigFile => ({ path, text, statements: parseNft(text), included: new Map() });
  const root = file('/etc/nftables.conf', main);
  const include = includesOf(main, root.statements)[0];
  if (include !== undefined) root.included.set(include.statement.start, included.map(({ path, text }) => file(path, text)));
  return root;
}

describe('findTableInConfig and definesBefore', () => {
  it('follows includes, and takes the variables defined before the table', () => {
    const root = config('define A = 1\ninclude "/etc/nftables.d/*.nft"\ndefine C = 3\n', { path: '/etc/nftables.d/a.nft', text: 'define B = 2\ntable inet t {\n\tchain c {\n\t}\n}\n' });
    const site = findTableInConfig(root, 'inet', 't');
    expect(site.file?.path).toBe('/etc/nftables.d/a.nft');
    expect(site.problem).toBeUndefined();
    expect(definesBefore(root, { file: site.file!, statement: site.statement! })).toEqual(['define A = 1', 'define B = 2']);
    expect(findTableInConfig(root, 'inet', 'nope')).toEqual({ file: undefined, statement: undefined });
  });

  it('takes an empty block and delete table for a fresh start, not for a second definition', () => {
    const fresh = config('table inet t {}\ndelete table inet t\ntable inet t {\n\tchain c {\n\t}\n}\n');
    expect(findTableInConfig(fresh, 'inet', 't').problem).toBeUndefined();
    expect(findTableInConfig(config('table inet t {\n\tchain a {\n\t}\n}\ntable inet t {\n\tchain b {\n\t}\n}\n'), 'inet', 't').problem).toMatch(/defined in 2 places/);
    expect(findTableInConfig(config('table inet t {\n\tchain a {\n\t}\n}\nadd rule inet t a accept\n'), 'inet', 't').problem).toMatch(/commands outside its block/);
    expect(findTableInConfig(config('table ip t {\n\tinclude "/etc/x.nft"\n}\n'), 'ip', 't').problem).toMatch(/includes other files/);
    // Commands for another table are not this one's.
    expect(findTableInConfig(config('table inet t {\n\tchain a {\n\t}\n}\nadd rule ip t a accept\n'), 'inet', 't').problem).toBeUndefined();
  });
});

describe('editTableInFile', () => {
  it('changes one rule, every other line as it was written', () => {
    const result = edit(LISTED.replace('ip saddr @blocked drop', 'ip saddr @blocked reject'));
    expect(result.text).toBe(FILE.replace('ip saddr @blocked drop', 'ip saddr @blocked reject'));
  });

  it('removes a rule with its line, and adds one after the rule before it', () => {
    const after = LISTED.replace('\t\tiifname "eth0" tcp dport { 22, 2222 } drop\n', '').replace('\t\tip saddr @blocked drop\n', '\t\tip saddr @blocked drop\n\t\tcounter packets 0 bytes 0 log prefix "dropped: "\n');
    const result = edit(after).text!;
    expect(result).not.toContain('iifname $WAN');
    expect(result).toContain('\t\tip saddr $LAN tcp dport $SSH_PORTS accept # admins\n\t\tip saddr @blocked drop\n\t\tcounter log prefix "dropped: "\n\t}');
    expect(result).toContain('# SSH from the LAN only.');
  });

  it('adds a rule first in a chain, after its type and policy', () => {
    const result = edit(LISTED.replace('\t\tiif "lo" accept\n', '\t\ttcp dport 80 accept\n\t\tiif "lo" accept\n')).text!;
    expect(result).toContain('\t\ttype filter hook input priority 0; policy drop;\n\t\ttcp dport 80 accept\n\n\t\t# Loopback');
  });

  it('writes a changed policy, and the table comment hopdeck marks its tables with', () => {
    const after = withManagedComment(LISTED.replace('hook forward priority filter; policy drop;', 'hook forward priority filter; policy accept;'));
    const result = edit(after).text!;
    expect(result).toContain('table inet filter {\n\tcomment "managed by hopdeck"\n\tset blocked {');
    expect(result).toContain('\tchain forward {\n\t\ttype filter hook forward priority filter; policy accept;\n\t}');
    expect(result).toContain('type filter hook input priority 0; policy drop;');
  });

  it('rewrites a changed set, adds a chain, removes one', () => {
    const after = LISTED.replace('elements = { 203.0.113.0/24 }', 'elements = { 198.51.100.0/24, 203.0.113.0/24 }').replace(
      '\tchain forward {\n\t\ttype filter hook forward priority filter; policy drop;\n\t}\n',
      '\tchain ssh {\n\t\ttcp dport 22 accept\n\t}\n',
    );
    const result = edit(after).text!;
    expect(result).toContain('\t\telements = { 198.51.100.0/24, 203.0.113.0/24 }\n\t}\n\n\tchain input {');
    expect(result).not.toContain('chain forward');
    expect(result).toContain('\t\tip saddr @blocked drop\n\t}\n\n\tchain ssh {\n\t\ttcp dport 22 accept\n\t}\n}\n');
    // The other table is left alone.
    expect(result).toContain('table inet other {\n\tchain x {\n\t}\n}\n');
  });

  it('keeps the file’s indentation', () => {
    const spaces = FILE.replace(/\t/g, '    ');
    const result = edit(LISTED.replace('\t\tct state established,related accept\n', '\t\tct state established,related accept\n\t\ttcp dport 80 accept\n'), spaces).text!;
    expect(result).toContain('        ct state established,related accept\n        tcp dport 80 accept\n');
  });

  it('will not guess when the file has other rules than the live table', () => {
    const fewer = FILE.replace('\t\tip saddr @blocked drop\n', '');
    expect(edit(LISTED, fewer).problem).toMatch(/4 rules where 5 are live/);
  });
});

describe('whole tables in files', () => {
  it('replaces the block with the table as nft lists it, counters from zero', () => {
    const listed = LISTED.replace('ip saddr @blocked drop', 'ip saddr @blocked counter packets 4 bytes 240 drop');
    const result = replaceTableInFile(FILE, filterOf(FILE), listed);
    expect(result).toContain('define WAN = "eth0"\n');
    expect(result).toContain('\t\tiifname "eth0" tcp dport { 22, 2222 } drop\n');
    expect(result).toContain('\t\tip saddr @blocked counter drop\n');
    expect(result).toContain('}\n\ntable inet other {');
  });

  it('removes a table, and appends one', () => {
    const removed = removeTableFromFile(FILE, filterOf(FILE));
    expect(removed).toBe(FILE.replace(/table inet filter \{[\s\S]*?\n\}\n/, ''));
    expect(appendTable('flush ruleset\n', 'table ip t {\n\tchain c {\n\t}\n}\n')).toBe('flush ruleset\n\ntable ip t {\n\tchain c {\n\t}\n}\n');
    expect(appendTable('', 'table ip t {\n}\n')).toBe('table ip t {\n}\n');
  });
});

describe('editElementsInFile', () => {
  it('adds and removes elements in the elements as written', () => {
    const result = editElementsInFile(FILE, filterOf(FILE), 'set', 'blocked', ['198.51.100.7 comment "bot"'], ['203.0.113.0/24']);
    expect(result.text).toContain('\t\telements = { 198.51.100.7 comment "bot" }\n');
    expect(editElementsInFile(FILE, filterOf(FILE), 'set', 'blocked', [], ['10.0.0.1']).problem).toMatch(/10.0.0.1 is not written/);
    const empty = editElementsInFile(FILE, filterOf(FILE), 'set', 'blocked', [], ['203.0.113.0/24']).text!;
    expect(empty).toContain('\t\tflags interval\n\t}');
  });

  it('adds an elements statement to a set without one', () => {
    const bare = FILE.replace('\t\telements = { 203.0.113.0/24 }\n', '');
    expect(editElementsInFile(bare, filterOf(bare), 'set', 'blocked', ['10.0.0.1'], []).text).toContain('\t\tflags interval\n\t\telements = { 10.0.0.1 }\n\t}');
  });
});

describe('dormantCopy and ownLinesMatch', () => {
  it('loads the block under another name, dormant, with the variables, without its own flags', () => {
    const text = FILE.replace('table inet filter {\n', 'table inet filter {\n\tflags owner\n');
    const copy = dormantCopy(text, filterOf(text), 'inet', 'hopdeck_check_1', ['define WAN = "eth0"']);
    expect(copy.startsWith('define WAN = "eth0"\ntable inet hopdeck_check_1 {\n\tflags dormant\n')).toBe(true);
    expect(copy).not.toContain('owner');
    expect(copy).toContain('iifname $WAN tcp dport $SSH_PORTS drop');
  });

  it('compares the table’s comment and flags with a listing', () => {
    expect(ownLinesMatch(FILE, filterOf(FILE), LISTED, 'inet', 'filter')).toBe(true);
    expect(ownLinesMatch(FILE, filterOf(FILE), withManagedComment(LISTED), 'inet', 'filter')).toBe(false);
    const marked = FILE.replace('table inet filter {\n', 'table inet filter {\n\tcomment "managed by hopdeck";\n');
    expect(ownLinesMatch(marked, filterOf(marked), withManagedComment(LISTED), 'inet', 'filter')).toBe(true);
  });
});

describe('rules and variables as the editor shows them', () => {
  it('puts a rule on one line, without comments, strings kept as they are', () => {
    expect(oneLine('ip protocol icmp icmp type {\n\techo-reply,  # type 0\n\techo-request\n} accept \\\n\tcomment "Accept  ICMP"')).toBe('ip protocol icmp icmp type { echo-reply, echo-request } accept comment "Accept  ICMP"');
  });

  it('lists each chain\'s rules, and the variables defined before the table', () => {
    expect(fileRules(FILE, filterOf(FILE)).get('input')).toEqual([
      'iif lo accept',
      'ct state established,related accept',
      'iifname $WAN tcp dport $SSH_PORTS drop',
      'ip saddr $LAN tcp dport $SSH_PORTS accept',
      'ip saddr @blocked drop',
    ]);
    expect(variablesOf(['define WAN = "eth0"', 'define LAN = 192.168.1.0/24', 'redefine WAN = "eth1"', 'define X = 1', 'undefine X'])).toEqual([
      { name: 'WAN', value: '"eth1"' },
      { name: 'LAN', value: '192.168.1.0/24' },
    ]);
  });

  it('compares a change with the rules as shown, so their variables stay', () => {
    const shown = LISTED.replace('iifname "eth0" tcp dport { 22, 2222 } drop', 'iifname $WAN tcp dport $SSH_PORTS drop').replace(
      'ip saddr 192.168.1.0/24 tcp dport { 22, 2222 } accept',
      'ip saddr $LAN tcp dport $SSH_PORTS accept',
    );
    const after = shown.replace('iifname $WAN tcp dport $SSH_PORTS drop', 'iifname $WAN tcp dport $SSH_PORTS reject');
    const result = editTableInFile(FILE, filterOf(FILE), 'inet', 'filter', LISTED, after, shown).text!;
    expect(result).toBe(FILE.replace('iifname $WAN tcp dport $SSH_PORTS drop', 'iifname $WAN tcp dport $SSH_PORTS reject'));
  });
});
