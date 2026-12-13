// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import {
  appendTable,
  CHECK_TABLE_PREFIX,
  COUNTRY_SETS_FILE,
  countrySetsFile,
  countrySetsIn,
  countrySetsInFile,
  definesBefore,
  diffLines,
  reviewDiff,
  dormantCopy,
  editElementsInFile,
  editTableInFile,
  fileRules,
  findTableInConfig,
  GEOIP_TABLE,
  includesOf,
  isManaged,
  MANAGED_COMMENT,
  normalizedTable,
  nftName,
  NftSyntaxError,
  ownLinesMatch,
  parseListing,
  parseNft,
  parseRuleset,
  platform,
  removeTableFromFile,
  replaceTableInFile,
  tableFileName,
  tableKey,
  tableOf,
  tableShape,
  tableText,
  withTableComments,
  type ConfigFile,
  type CountrySetPlace,
  type DeploymentTable,
  type Executor,
  type Family,
  type FileEdit,
  type HostFacts,
  type HostKind,
  type NftStatement,
  type PersistChoices,
  type PersistedTable,
  type PersistenceStatus,
  type PersistPlan,
  type PersistPlanTable,
  type PersistResult,
  type TableFileSource,
  variablesOf,
} from '@hopdeck/core';
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { firewallReadOnly } from './deploy.ts';
import { copyAsRoot, removeTemporaries, sha256, userTemporaries, VERIFIED_COPY } from '../hosts/staging.ts';
import { HostError } from '../hosts/errors.ts';
import { runAsRoot, runNft, type NftAccess } from '../hosts/privilege.ts';

/**
 * Saving kept changes for boot, in the files nft loads then: each table where
 * a file defines it, changed only where it changed, so the variables,
 * comments and layout of the files stay as their authors wrote them. Tables
 * of other tools, which live only in the kernel (fail2ban's, say), are never
 * written anywhere.
 */

export interface PersistTarget {
  kind: HostKind;
  executor: Executor;
  access: NftAccess;
  facts: HostFacts;
}

/** Where the main configuration lives when the service does not say. */
const KNOWN_CONFIGS = ['/etc/nftables.conf', '/etc/sysconfig/nftables.conf', '/etc/nftables.nft'];
/** Where 0.5 and older kept copies of the tables; never a home for new ones. */
const OLD_DIRECTORY = '/etc/hopdeck/firewall';
/** How many dated copies of files hopdeck keeps. */
const BACKUPS_KEPT = 30;

/** The configuration that loads at boot, read with the files it includes. */
interface BootConfig {
  main: string;
  source: 'service' | 'guess';
  serviceEnabled: boolean | undefined;
  root: ConfigFile;
  /** Every file read, by path. */
  files: Map<string, ConfigFile>;
}

type Located = { config?: BootConfig; mainConfig: string | undefined; source: PersistenceStatus['source']; serviceEnabled: boolean | undefined; problem?: { code: 'persistence-unavailable'; detail: string } };

/** Reads the boot configuration, or says why it cannot be. */
async function bootConfig(target: PersistTarget): Promise<Located> {
  const unavailable = await unavailableReason(target);
  if (unavailable !== undefined) return { mainConfig: undefined, source: 'none', serviceEnabled: undefined, problem: unavailable };
  const found = await findMainConfig(target);
  if (found.mainConfig === undefined) return { ...found, problem: { code: 'persistence-unavailable', detail: 'no file that loads nftables at boot was found on this host' } };
  try {
    const files = new Map<string, ConfigFile>();
    const root = await readConfig(target.access, found.mainConfig, files);
    return { ...found, config: { main: found.mainConfig, source: found.source as 'service' | 'guess', serviceEnabled: found.serviceEnabled, root, files } };
  } catch (error) {
    if (error instanceof NftSyntaxError || error instanceof HostError) {
      return { ...found, problem: { code: 'persistence-unavailable', detail: error instanceof HostError ? error.detail : error.message } };
    }
    throw error;
  }
}

/** A file and, through its includes, the files it loads, as nft would load them. */
async function readConfig(access: NftAccess, main: string, files: Map<string, ConfigFile>): Promise<ConfigFile> {
  const read = async (path: string, text: string, depth: number): Promise<ConfigFile> => {
    let statements: NftStatement[];
    try {
      statements = parseNft(text);
    } catch (error) {
      if (error instanceof NftSyntaxError) throw new NftSyntaxError(`${path}, ${error.message}`);
      throw error;
    }
    const file: ConfigFile = { path, text, statements, included: new Map() };
    files.set(path, file);
    const includes = includesOf(text, statements);
    if (includes.length === 0) return file;
    // nft's own limit, which also stops a file that includes itself.
    if (depth >= 16) throw new HostError('persistence-unavailable', `${path} includes files more than 16 levels deep`);
    const patterns = includes.map((include) => includePath(include.path));
    const contents = await readFiles(access, patterns);
    for (const [index, include] of includes.entries()) {
      const children: ConfigFile[] = [];
      for (const child of contents.get(patterns[index]!) ?? []) children.push(await read(child.path, child.text, depth + 1));
      file.included.set(include.statement.start, children);
    }
    return file;
  };
  const [first] = (await readFiles(access, [main])).get(main) ?? [];
  if (first === undefined) throw new HostError('persistence-unavailable', `${main} cannot be read`);
  return read(main, first.text, 0);
}

/**
 * Where nft looks for an included file: an absolute path as it is, "./" and
 * "../" from where the service runs it (/), any other relative path in its
 * include directory, /etc.
 */
function includePath(path: string): string {
  if (path.startsWith('/')) return path;
  if (path.startsWith('./') || path.startsWith('../')) return posix.resolve('/', path);
  return `/etc/${path}`;
}

/** The files each pattern matches, sorted as nft's glob sorts them, with their content; read as root. */
async function readFiles(access: NftAccess, patterns: readonly string[]): Promise<Map<string, { path: string; text: string }[]>> {
  const script = [
    'LC_ALL=C; export LC_ALL',
    'for p in "$@"; do',
    "\tprintf 'P\\0%s\\0' \"$p\"",
    '\tIFS=',
    '\tfor f in $p; do',
    '\t\t[ -f "$f" ] || continue',
    "\t\tprintf 'F\\0%s\\0' \"$f\"; cat -- \"$f\"; printf '\\0'",
    '\tdone',
    'done',
  ].join('\n');
  const read = await runAsRoot(access, ['sh', '-c', script, 'sh', ...patterns]);
  if (read.exitCode !== 0) throw new HostError('command-failed', read.stderr.trim() || `reading ${patterns.join(', ')} failed with code ${read.exitCode}`);
  const parts = read.stdout.split('\0');
  const files = new Map<string, { path: string; text: string }[]>();
  let pattern = '';
  for (let at = 0; at < parts.length - 1; ) {
    if (parts[at] === 'P') {
      pattern = parts[at + 1]!;
      files.set(pattern, []);
      at += 2;
    } else if (parts[at] === 'F') {
      files.get(pattern)!.push({ path: parts[at + 1]!, text: parts[at + 2]! });
      at += 3;
    } else {
      at += 1;
    }
  }
  return files;
}

/**
 * Where a table no file defines goes: a file of its own in a directory under
 * /etc the main configuration includes with a wildcard,
 * `include "/etc/nftables.d/*.nft"`; else the end of the main file.
 */
function newTablePlace(config: BootConfig): { kind: 'directory'; directory: string; file: (family: Family, name: string) => string } | { kind: 'main' } {
  for (const include of includesOf(config.root.text, config.root.statements)) {
    const pattern = includePath(include.path);
    const directory = posix.dirname(pattern);
    const base = posix.basename(pattern);
    // Configuration lives in /etc; Alpine also includes /var/lib/nftables, where its service saves the state it dumps.
    if (directory === OLD_DIRECTORY || !directory.startsWith('/etc/') || /[*?[]/.test(directory)) continue;
    const match = /^([^*?[]*)\*([^*?[]*)$/.exec(base);
    if (match === null) continue;
    return { kind: 'directory', directory, file: (family, name) => `${directory}/${match[1]}${tableFileName(family, name).replace(/\.nft$/, '')}${match[2]}` };
  }
  return { kind: 'main' };
}

/**
 * A table as the file that defines it writes it, when the file is the live
 * table: each chain's rules with their variables, one line each, and the
 * variables defined before it. Undefined where no file defines the table.
 */
export async function tableSource(target: PersistTarget, family: Family, name: string): Promise<TableFileSource | undefined> {
  const located = await bootConfig(target);
  if (located.config === undefined) return undefined;
  const site = findTableInConfig(located.config.root, family, name);
  if (site.file === undefined || site.statement === undefined) return undefined;
  const file = site.file;
  const statement = site.statement;
  const defines = definesBefore(located.config.root, { file, statement });
  const source: TableFileSource = { file: file.path, line: file.text.slice(0, statement.start).split('\n').length, variables: variablesOf(defines) };
  if (site.problem !== undefined) return { ...source, problem: site.problem };
  const json = await liveJson(target.access);
  const listing = tableText(await liveListing(target.access), family, name);
  const [copy] = await dormantShapes(target, [{ family, script: (name_) => dormantCopy(file.text, statement, family, name_, defines) }]);
  if (copy!.error !== undefined) return { ...source, problem: `nft could not load the table as the file defines it: ${copy!.error}` };
  if (listing === undefined || copy!.shape !== tableShape(json, family, name)) return { ...source, problem: `${file.path} defines ${family} ${name} other than it is live` };
  return { ...source, rules: Object.fromEntries(fileRules(file.text, statement)) };
}

/** The file that defines a table, and the main file nft loads at boot; undefined where no file defines it. */
export async function tableLocation(target: PersistTarget, family: Family, name: string): Promise<{ file: string; main: string } | undefined> {
  const located = await bootConfig(target);
  if (located.config === undefined) return undefined;
  const site = findTableInConfig(located.config.root, family, name);
  return site.file === undefined || site.problem !== undefined ? undefined : { file: site.file.path, main: located.config.main };
}

/** The file of the networks of the sets of countries, the main file that includes it, and the sets; undefined where the configuration has none. */
export async function countrySetsLocation(target: PersistTarget): Promise<{ file: string; main: string; sets: CountrySetPlace[] } | undefined> {
  const { config } = await bootConfig(target);
  const file = config?.files.get(COUNTRY_SETS_FILE);
  return config === undefined || file === undefined ? undefined : { file: file.path, main: config.main, sets: countrySetsInFile(file.text) };
}

/**
 * What loading a definition with variables needs: the defines before the
 * table in its file. With `shown`, the table as the editor showed it, also
 * whether that is the live table rule for rule, so that rules the same as
 * shown can be left alone. Undefined where no file defines the table.
 */
export async function fileContext(target: PersistTarget, family: Family, name: string, shown: string | undefined): Promise<{ defines: string[]; aligned: boolean } | undefined> {
  const located = await bootConfig(target);
  if (located.config === undefined) return undefined;
  const site = findTableInConfig(located.config.root, family, name);
  if (site.file === undefined || site.statement === undefined) return undefined;
  const defines = definesBefore(located.config.root, { file: site.file, statement: site.statement });
  const block = shown === undefined ? undefined : tableIn(shown, family, name, true);
  if (shown === undefined || block === undefined) return { defines, aligned: false };
  const json = await liveJson(target.access);
  const [copy] = await dormantShapes(target, [{ family, script: (name_) => dormantCopy(shown, block, family, name_, defines) }]);
  return { defines, aligned: copy!.error === undefined && copy!.shape === tableShape(json, family, name) };
}

/** What hopdeck needs to know about a change to save it: the table, and for elements what came and went. */
export interface PersistInput {
  table: DeploymentTable;
  elements?: { add: readonly string[]; remove: readonly string[] };
  /** The table as the editor showed it, with the file's rules, when that was the live table rule for rule. */
  shown?: string;
}

/** What planning keeps for writing: each table's live shape before the change, and what each file was. */
export interface PersistBasis {
  shapes: Map<string, string | undefined>;
  files: Map<string, string>;
}

/**
 * How saving the change would go, for the review before it is applied. The
 * shapes of the live tables are taken now, before the change: writing
 * compares the files with them.
 */
export async function planPersist(target: PersistTarget, inputs: readonly PersistInput[]): Promise<{ plan: PersistPlan; basis: PersistBasis }> {
  const located = await bootConfig(target);
  const basis: PersistBasis = { shapes: new Map(), files: new Map() };
  if (located.config === undefined) {
    return { plan: { mainConfig: located.mainConfig, tables: [], ...(located.problem !== undefined && { problem: located.problem }) }, basis };
  }
  const config = located.config;
  for (const [path, file] of config.files) basis.files.set(path, file.text);
  const json = await liveJson(target.access);
  for (const { table } of inputs) basis.shapes.set(tableKey(table.family, table.name), tableShape(json, table.family, table.name));
  const work = await planTables(target, config, inputs, basis, {}, 'preview');
  return { plan: { mainConfig: config.main, tables: work.tables, ...(work.countrySets !== undefined && { countrySets: work.countrySets }) }, basis };
}

/**
 * Saves a kept change for boot as planned, with the user's choices for the
 * tables that could not be changed in place. If a file changed since the
 * plan, nothing is written: what the review showed would no longer be true.
 */
export async function persistChange(target: PersistTarget, inputs: readonly PersistInput[], basis: PersistBasis, choices: PersistChoices): Promise<PersistResult> {
  const result: PersistResult = { written: [], removed: [], skipped: [], notManaged: [] };
  try {
    const located = await bootConfig(target);
    if (located.config === undefined) return { ...result, ...(located.problem !== undefined && { problem: located.problem }) };
    const config = located.config;
    // hopdeck's file of countries' networks is written anew whatever it was; a timer on the host may have.
    const changed = [...basis.files].filter(([path, text]) => path !== COUNTRY_SETS_FILE && config.files.get(path)?.text !== text).map(([path]) => path);
    if (changed.length > 0) {
      return { ...result, problem: { code: 'persistence-unavailable', detail: `${changed.join(', ')} changed since the change was reviewed, so hopdeck wrote nothing; save the tables from "After a reboot"` } };
    }
    const work = await planTables(target, config, inputs, basis, choices, 'write');
    for (const table of work.tables) {
      const label = `${table.family} ${table.name}`;
      if (table.notManaged === true) result.notManaged.push(label);
      else if (table.how === 'none' && table.problem === undefined) {
        if (table.choice !== undefined) result.skipped.push(label);
      }
    }
    const problems = work.tables.filter((table) => table.problem !== undefined);
    const written = await writeFiles(target, config, work.texts);
    return {
      ...result,
      written: written.written,
      removed: written.removed,
      backups: written.backups,
      ...(problems.length > 0 && { problem: { code: problems[0]!.problem!.code, detail: problems.map((table) => `${table.family} ${table.name}: ${table.problem!.detail}`).join('\n') } }),
    };
  } catch (error) {
    return { ...result, problem: { code: error instanceof HostError ? error.code : 'command-failed', detail: error instanceof HostError ? error.detail : String(error) } };
  }
}

/**
 * Writes one table as it is live into the files: in place of its block when
 * a file defines it, else where new tables go. For a table whose file says
 * something else, chosen in "After a reboot".
 */
export async function saveTable(target: PersistTarget, family: Family, name: string): Promise<PersistResult> {
  const result: PersistResult = { written: [], removed: [], skipped: [], notManaged: [] };
  const located = await bootConfig(target);
  if (located.config === undefined) return { ...result, ...(located.problem !== undefined && { problem: located.problem }) };
  const config = located.config;
  const listing = await liveListing(target.access);
  const text = tableText(listing, family, name);
  if (text === undefined) return { ...result, problem: { code: 'table-not-editable', detail: `${family} ${name} does not exist` } };
  const texts = new Map<string, string | undefined>();
  const site = findTableInConfig(config.root, family, name);
  if (site.problem !== undefined) return { ...result, problem: { code: 'persistence-unavailable', detail: site.problem } };
  if (site.file !== undefined && site.statement !== undefined) texts.set(site.file.path, replaceTableInFile(site.file.text, site.statement, normalizedTable(text)));
  else {
    const placed = place(config, family, name, normalizedTable(text), texts);
    if (placed.problem !== undefined) return { ...result, problem: { code: 'persistence-unavailable', detail: placed.problem } };
  }
  planCountrySets(config, texts, [listing]);
  return { ...result, ...(await writeFiles(target, config, texts)) };
}

interface TablesWork {
  tables: PersistPlanTable[];
  /** Each file's new text; undefined to remove the file. */
  texts: Map<string, string | undefined>;
  countrySets?: NonNullable<PersistPlan['countrySets']>;
}

/** Plans (and, to write, computes) what each table does to the files. */
async function planTables(target: PersistTarget, config: BootConfig, inputs: readonly PersistInput[], basis: PersistBasis, choices: PersistChoices, mode: 'preview' | 'write'): Promise<TablesWork> {
  const texts = new Map<string, string | undefined>();
  const current = (path: string) => (texts.has(path) ? texts.get(path) : config.files.get(path)?.text);
  const tables: PersistPlanTable[] = [];
  const live = mode === 'write' ? await liveListing(target.access) : undefined;

  for (const { table, elements, shown } of inputs) {
    const { family, name } = table;
    const key = `${family} ${name}`;
    const entry: PersistPlanTable = { family, name, how: 'none', diff: [] };
    tables.push(entry);
    const site = findTableInConfig(config.root, family, name);
    const managed = table.action === 'delete' || table.action === 'elements' ? hasMarker(table.before) : table.action === 'adopt' || hasMarker(table.after);
    if (!managed) {
      entry.notManaged = true;
      continue;
    }

    // The table as it should load at boot: the definition, or for elements the table as it is now.
    const listed = table.action === 'elements' ? (live === undefined ? table.before : tableText(live, family, name)) : table.after;
    const after = listed === undefined ? undefined : normalizedTable(listed);
    // Only networks of countries change, which the table's file does not hold.
    if (table.action === 'replace' && table.before !== undefined && normalizedTable(table.before) === after) continue;
    if (site.problem !== undefined) {
      entry.problem = { code: 'persistence-unavailable', detail: site.problem };
      continue;
    }

    if (site.file === undefined || site.statement === undefined) {
      if (after === undefined) continue;
      const placed = place(config, family, name, after, texts);
      if (placed.problem !== undefined) entry.problem = { code: 'persistence-unavailable', detail: placed.problem };
      else {
        Object.assign(entry, { how: placed.how, file: placed.file, diff: reviewDiff(placed.before, placed.after) });
        if (placed.include !== undefined) entry.include = { file: config.main, diff: reviewDiff(placed.include.before, placed.include.after) };
      }
      continue;
    }

    const path = site.file.path;
    const text = current(path)!;
    const statement = tableIn(text, family, name);
    if (statement === undefined) {
      entry.problem = { code: 'persistence-unavailable', detail: `${key} is no longer where it was in ${path}` };
      continue;
    }
    entry.file = path;
    if (after === undefined) {
      const removed = removeTableFromFile(text, statement);
      Object.assign(entry, { how: 'remove', diff: reviewDiff(text, removed) });
      // A file of its own that holds nothing else goes with it, and an include of it alone; the main file stays.
      const empty = path !== config.main && parseNft(removed).length === 0;
      texts.set(path, empty ? undefined : removed);
      if (empty) {
        const main = texts.has(config.main) ? texts.get(config.main)! : config.root.text;
        const without = withoutInclude(main, path);
        if (without !== main) {
          texts.set(config.main, without);
          entry.include = { file: config.main, diff: reviewDiff(main, without) };
        }
      }
      continue;
    }

    const defines = definesBefore(config.root, { file: site.file, statement: site.statement });
    const inPlace = await changeInPlace(target, text, statement, table, after, elements, defines, basis.shapes.get(tableKey(family, name)), shown);
    if (inPlace.text !== undefined) {
      Object.assign(entry, { how: 'in-place', diff: reviewDiff(text, inPlace.text) });
      texts.set(path, inPlace.text);
      continue;
    }
    const whole = replaceTableInFile(text, statement, after);
    entry.choice = inPlace.choice;
    entry.diff = reviewDiff(text, whole);
    if (choices[key] === 'whole') {
      entry.how = 'whole';
      texts.set(path, whole);
    }
  }
  // The networks as they are live; before the change is, as its definitions have them.
  const countrySets = planCountrySets(config, texts, live !== undefined ? [live] : [...inputs.flatMap(({ table }) => table.after ?? []), ...inputs.flatMap(({ table }) => table.before ?? [])]);
  return { tables, texts, ...(countrySets !== undefined && { countrySets }) };
}

/**
 * The file of the networks of the sets of countries the files declare once
 * written as `texts` says, with its include at the end of the main file; or
 * its removal with the last such set. A set `listings` do not show keeps
 * what the file has.
 */
function planCountrySets(config: BootConfig, texts: Map<string, string | undefined>, listings: readonly string[]): PersistPlan['countrySets'] {
  const old = config.files.get(COUNTRY_SETS_FILE)?.text;
  const places = [...new Set([...config.files.keys(), ...texts.keys()])]
    .filter((path) => path !== COUNTRY_SETS_FILE)
    .flatMap((path) => countrySetsInFile((texts.has(path) ? texts.get(path) : config.files.get(path)?.text) ?? ''));
  const text = places.length === 0 ? undefined : countrySetsFile(places, [...listings, ...(old === undefined ? [] : [old])]);
  if (text === old) return undefined;
  texts.set(COUNTRY_SETS_FILE, text);
  const main = texts.has(config.main) ? texts.get(config.main)! : config.root.text;
  const included = includesOf(main, parseNft(main)).some((include) => includePath(include.path) === COUNTRY_SETS_FILE);
  const next =
    text === undefined
      ? withoutInclude(main, COUNTRY_SETS_FILE)
      : included
        ? main
        : `${main.replace(/\n*$/, '')}\n\n# Added by hopdeck: the networks of the countries that rules name. It stays after the tables.\ninclude "${COUNTRY_SETS_FILE}"\n`;
  if (next !== main) texts.set(config.main, next);
  return { file: COUNTRY_SETS_FILE, how: text === undefined ? 'remove' : 'write', ...(next !== main && { include: { file: config.main, diff: reviewDiff(main, next) } }) };
}

/**
 * The file with the table changed in place, or why it cannot be: the file's
 * table is not the live one as it was before the change (`baseShape`), the
 * change cannot be made there, or what hopdeck would write would load as
 * something else than `after`. Copies of the table are loaded dormant to
 * tell.
 */
async function changeInPlace(
  target: PersistTarget,
  text: string,
  statement: NftStatement,
  table: DeploymentTable,
  after: string,
  elements: PersistInput['elements'],
  defines: readonly string[],
  baseShape: string | undefined,
  shown: string | undefined,
): Promise<{ text?: string; choice?: NonNullable<PersistPlanTable['choice']> }> {
  const { family, name } = table;
  const before = table.before;
  if (before === undefined || baseShape === undefined) {
    return { choice: { reason: 'not-in-place', detail: `${family} ${name} was not live before the change, so hopdeck cannot tell which of the file's rules is which` } };
  }
  const copies = await dormantShapes(target, [
    { family, script: (name_) => dormantCopy(text, statement, family, name_, defines) },
  ]);
  const file = copies[0]!;
  if (file.error !== undefined) return { choice: { reason: 'not-in-place', detail: `nft could not load the table as the file defines it: ${file.error}` } };
  if (file.shape !== baseShape || !ownLinesMatch(text, statement, before, family, name)) {
    const written = file.listing === undefined ? '' : normalizedTable(fromCopy(file.listing, family, name));
    // Blank lines tell nothing here; nft puts one after a copy's flags.
    const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '').join('\n');
    return { choice: { reason: 'differs', detail: `the file defines ${family} ${name} other than it was live`, differences: reviewDiff(lines(written), lines(normalizedTable(before))) } };
  }

  const edited: FileEdit =
    table.action === 'elements' && table.set !== undefined && elements !== undefined
      ? editElementsInFile(text, statement, table.set.kind, table.set.name, elements.add, elements.remove)
      : editTableInFile(text, statement, family, name, normalizedTable(before), after, shown);
  if (edited.text === undefined) return { choice: { reason: 'not-in-place', detail: edited.problem } };

  // What the edited file defines must be the new table exactly.
  const planned = tableIn(edited.text, family, name);
  if (planned === undefined) return { choice: { reason: 'not-in-place', detail: 'the table was lost in the edit' } };
  const [check, wanted] = await dormantShapes(target, [
    { family, script: (name_) => dormantCopy(edited.text, planned, family, name_, defines) },
    ...(table.action === 'elements' || table.action === 'adopt' ? [] : [{ family, script: (name_: string) => dormantCopy(after, tableIn(after, family, name, true)!, family, name_, defines) }]),
  ]);
  const wantedShape = wanted === undefined ? baseShape : wanted.shape;
  if (check!.error !== undefined || check!.shape !== wantedShape || !ownLinesMatch(edited.text, planned, after, family, name)) {
    return { choice: { reason: 'not-in-place', detail: `the file as hopdeck would change it would not load as the new table${check!.error === undefined ? '' : `: ${check!.error}`}` } };
  }
  return { text: edited.text };
}

/** A table no file defines, added where new tables go; the texts are updated. */
function place(
  config: BootConfig,
  family: Family,
  name: string,
  after: string,
  texts: Map<string, string | undefined>,
): { how: 'new-file' | 'append'; file: string; before: string; after: string; include?: { before: string; after: string }; problem?: undefined } | { problem: string } {
  const where = newTablePlace(config);
  // GeoIP's table, thousands of ranges, gets a file of its own even where the configuration includes no directory.
  const own = where.kind === 'main' && family === 'inet' && name === GEOIP_TABLE;
  const path = where.kind === 'directory' ? where.file(family, name) : own ? GEOIP_FILE : config.main;
  const existing = texts.has(path) ? texts.get(path) : config.files.get(path)?.text;
  if (existing !== undefined && tableIn(existing, family, name, true) !== undefined) return { problem: `${path} already has a block for ${family} ${name}` };
  const text = appendTable(existing ?? '', after);
  texts.set(path, text);
  const how = (where.kind === 'directory' || own) && existing === undefined ? 'new-file' : 'append';
  if (!own) return { how, file: path, before: existing ?? '', after: text };
  const main = texts.has(config.main) ? texts.get(config.main)! : config.root.text;
  const included = includesOf(main, parseNft(main)).some((include) => includePath(include.path) === path);
  if (included) return { how, file: path, before: existing ?? '', after: text };
  const withInclude = `${main.replace(/\n*$/, '')}\n\n# Added by hopdeck: its GeoIP table, made from the policies in its GeoIP tab.\ninclude "${path}"\n`;
  texts.set(config.main, withInclude);
  return { how, file: path, before: existing ?? '', after: text, include: { before: main, after: withInclude } };
}

/** Where GeoIP's table goes on a host whose configuration includes no directory. */
const GEOIP_FILE = '/etc/nftables.d/hopdeck-geoip.nft';

/** The main file without the include statements that load exactly `path`, with a comment hopdeck put above them. */
function withoutInclude(main: string, path: string): string {
  const lines = main.split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    const include = /^\s*include\s+"([^"]+)"\s*;?\s*$/.exec(line);
    if (include !== null && includePath(include[1]!) === path) {
      if (kept.at(-1)?.startsWith('# Added by hopdeck: ')) kept.pop();
      if (kept.at(-1) === '') kept.pop();
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

/** The block of a table in a file's text; with `any`, an empty one too. */
function tableIn(text: string, family: Family, name: string, any = false): NftStatement | undefined {
  return parseNft(text).find((statement) => {
    const table = tableOf(text, statement);
    return table?.family === family && table.name === name && (any || statement.block!.body.length > 0);
  });
}

/** A dormant copy's listing under the table's own name, without the copy's flag. */
function fromCopy(listing: string, family: Family, name: string): string {
  const [, ...rest] = listing.split('\n');
  return [`table ${family} ${nftName(name)} {`, ...rest.filter((line) => line !== '\tflags dormant')].join('\n');
}

function hasMarker(definition: string | undefined): boolean {
  return definition !== undefined && definition.split('\n').some((line) => line.startsWith(`\tcomment "${MANAGED_COMMENT}`));
}

/**
 * Loads each script, which defines one table under the name it is given, as
 * a dormant copy that filters nothing; reads back what nft made of it, its
 * shape and listing; then removes the copies again.
 */
async function dormantShapes(
  target: PersistTarget,
  copies: readonly { family: Family; script: (name: string) => string }[],
): Promise<{ shape?: string; listing?: string; error?: string }[]> {
  const names = copies.map(() => `${CHECK_TABLE_PREFIX}${randomBytes(4).toString('hex')}`);
  const files = await userTemporaries(target, copies.map((copy, index) => copy.script(names[index]!)));
  const loaded: number[] = [];
  const results: { shape?: string; listing?: string; error?: string }[] = copies.map(() => ({}));
  try {
    for (const [index, path] of files.entries()) {
      const run = await runNft(target.access, ['-f', path]);
      if (run.exitCode === 0) loaded.push(index);
      else results[index]!.error = run.stderr.trim() || `nft exited with code ${run.exitCode}`;
    }
    if (loaded.length > 0) {
      const json = await liveJson(target.access);
      const listing = await liveListing(target.access);
      for (const index of loaded) {
        const family = copies[index]!.family;
        results[index]!.shape = tableShape(json, family, names[index]!);
        results[index]!.listing = tableText(listing, family, names[index]!);
      }
    }
  } finally {
    for (const index of loaded) await runNft(target.access, ['delete', 'table', copies[index]!.family, names[index]!]).catch(() => undefined);
    await removeTemporaries(target, files);
  }
  return results;
}

async function liveJson(access: NftAccess): Promise<unknown> {
  const json = await runNft(access, ['-j', 'list', 'ruleset']);
  if (json.exitCode !== 0) throw new HostError('command-failed', json.stderr.trim());
  return JSON.parse(json.stdout);
}

async function liveListing(access: NftAccess): Promise<string> {
  const listing = await runNft(access, ['list', 'ruleset']);
  if (listing.exitCode !== 0) throw new HostError('command-failed', listing.stderr.trim());
  return listing.stdout;
}

/**
 * Writes the files: each over itself, so it keeps its mode, owner and SELinux
 * label, after a dated copy in hopdeck's state directory; new files as root's
 * alone. nft then checks the whole configuration; if it refuses it, every
 * file is put back as it was.
 */
async function writeFiles(target: PersistTarget, config: BootConfig, texts: Map<string, string | undefined>): Promise<{ written: string[]; removed: string[]; backups: string[] }> {
  const changes = [...texts].filter(([path, text]) => config.files.get(path)?.text !== text);
  if (changes.length === 0) return { written: [], removed: [], backups: [] };
  const before = await runNft(target.access, ['-c', '-f', config.main]);
  if (before.exitCode !== 0) {
    throw new HostError('persistence-unavailable', `nft -c already rejects ${config.main} as it is, so hopdeck will not change it. nft said: ${before.stderr.trim()}`);
  }

  const backupDirectory = `${platform(target.facts.platform).stateDir}/firewall/backups`;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const done: { path: string; backup: string | undefined }[] = [];
  const written: string[] = [];
  const removed: string[] = [];
  try {
    for (const [path, text] of changes) {
      const exists = config.files.has(path);
      // backups/20261205-094325/etc/nftables.conf: one directory a write, the paths as they are.
      const backup = exists ? `${backupDirectory}/${stamp}${path}` : undefined;
      if (backup !== undefined) {
        const copied = await runAsRoot(target.access, ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$2")" && chmod 700 "$3" && cp -p -- "$1" "$2"', 'sh', path, backup, backupDirectory]);
        if (copied.exitCode !== 0) throw new HostError('command-failed', copied.stderr.trim() || `copying ${path} failed`);
      }
      done.push({ path, backup });
      if (text === undefined) {
        await removeFile(target.access, path);
        removed.push(path);
      } else {
        if (exists) await writeOver(target, path, text);
        else await copyAsRoot(target, text, path);
        written.push(path);
      }
    }
    const check = await runNft(target.access, ['-c', '-f', config.main]);
    if (check.exitCode !== 0) throw new HostError('boot-config-rejected', `nft -c rejected ${config.main} as hopdeck changed it, so every file is back as it was. nft said: ${check.stderr.trim()}`);
  } catch (error) {
    for (const { path, backup } of done.reverse()) {
      if (backup === undefined) await removeFile(target.access, path).catch(() => undefined);
      else await runAsRoot(target.access, ['sh', '-c', 'cat -- "$1" > "$2"', 'sh', backup, path]).catch(() => undefined);
    }
    throw error;
  }
  // Files hopdeck makes of the countries' data, anew with each release, would push the copies of the others out.
  if (changes.every(([path]) => generated(config, path))) {
    if (done.some(({ backup }) => backup !== undefined)) await runAsRoot(target.access, ['rm', '-rf', '--', `${backupDirectory}/${stamp}`]).catch(() => undefined);
    return { written, removed, backups: [] };
  }
  await runAsRoot(target.access, ['sh', '-c', `cd "$1" 2>/dev/null && ls -1 | sort -r | tail -n +${BACKUPS_KEPT + 1} | while read -r d; do rm -rf -- "$d"; done`, 'sh', backupDirectory]).catch(() => undefined);
  return { written, removed, backups: done.flatMap(({ backup }) => (backup === undefined ? [] : [backup])) };
}

/** Whether a file holds only what hopdeck makes of the countries' data: the networks of sets, or GeoIP's table. */
function generated(config: BootConfig, path: string): boolean {
  if (path === COUNTRY_SETS_FILE) return true;
  const file = config.files.get(path);
  return file !== undefined && path !== config.main && file.statements.length > 0 && file.statements.every((statement) => tableOf(file.text, statement)?.name === GEOIP_TABLE);
}

/** Writes content over an existing file through a checked copy, keeping the file's mode, owner and label. */
async function writeOver(target: PersistTarget, path: string, content: string): Promise<void> {
  const [source] = await userTemporaries(target, [content]);
  const script = [VERIFIED_COPY, 'set -e', 'copy "$2" "$3" "$1.hopdeck-new"', 'cat "$1.hopdeck-new" > "$1"', 'rm -f "$1.hopdeck-new"'].join('\n');
  const written = await runAsRoot(target.access, ['sh', '-c', script, 'sh', path, source!, sha256(content)]);
  await removeTemporaries(target, [source!]);
  if (written.exitCode !== 0) throw new HostError('command-failed', written.stderr.trim() || `writing ${path} failed with code ${written.exitCode}`);
}

async function removeFile(access: NftAccess, path: string): Promise<void> {
  const removed = await runAsRoot(access, ['rm', '-f', '--', path]);
  if (removed.exitCode !== 0) throw new HostError('command-failed', removed.stderr.trim());
}

/** Whether saving is possible at all, and how each managed table stands in the files. */
export async function persistenceStatus(target: PersistTarget): Promise<PersistenceStatus> {
  const located = await bootConfig(target);
  const base = { mainConfig: located.mainConfig, source: located.source, serviceEnabled: located.serviceEnabled, newTables: undefined, tables: [] as PersistedTable[] };
  if (located.config === undefined) return { ...base, ...(located.problem !== undefined && { problem: located.problem }) };
  const config = located.config;
  const where = newTablePlace(config);
  const json = await liveJson(target.access);
  const listing = await liveListing(target.access);
  const ruleset = withTableComments(parseRuleset(json), parseListing(listing));

  const tables: PersistedTable[] = [];
  for (const { table } of ruleset.tables.filter((node) => isManaged(node.table))) {
    const { family, name } = table;
    const site = findTableInConfig(config.root, family, name);
    const at = site.file === undefined || site.statement === undefined ? {} : { file: site.file.path, line: site.file.text.slice(0, site.statement.start).split('\n').length };
    if (site.problem !== undefined) {
      tables.push({ family, name, ...at, state: 'unclear', detail: site.problem });
      continue;
    }
    if (site.file === undefined || site.statement === undefined) {
      tables.push({ family, name, state: 'missing' });
      continue;
    }
    const text = tableText(listing, family, name) ?? '';
    const defines = definesBefore(config.root, { file: site.file, statement: site.statement });
    const [copy] = await dormantShapes(target, [{ family, script: (name_) => dormantCopy(site.file!.text, site.statement!, family, name_, defines) }]);
    if (copy!.error !== undefined) {
      tables.push({ family, name, ...at, state: 'unclear', detail: `nft could not load the table as the file defines it: ${copy!.error}` });
      continue;
    }
    // The networks of its sets of countries, where they have any, have to be in hopdeck's file of them.
    const networks = countrySetsInFile(config.files.get(COUNTRY_SETS_FILE)?.text ?? '');
    const filled = countrySetsIn(text).every((set) => set.networks === 0 || networks.some((place) => place.family === family && place.table === name && place.name === set.name));
    const same = filled && copy!.shape === tableShape(json, family, name) && ownLinesMatch(site.file.text, site.statement, text, family, name);
    tables.push({ family, name, ...at, state: same ? 'saved' : 'differs' });
  }
  return { ...base, newTables: where.kind === 'directory' ? { kind: 'directory', directory: where.directory } : { kind: 'main' }, tables };
}

export async function enableService(target: PersistTarget): Promise<void> {
  const enabled = await runAsRoot(target.access, ['systemctl', 'enable', 'nftables.service']);
  if (enabled.exitCode !== 0) throw new HostError('command-failed', enabled.stderr.trim());
}

async function unavailableReason(target: PersistTarget): Promise<{ code: 'persistence-unavailable'; detail: string } | undefined> {
  if (target.kind === 'sandbox') {
    return { code: 'persistence-unavailable', detail: 'the sandbox is gone when hopdeck stops, so there is nothing to boot from' };
  }
  const readOnly = firewallReadOnly(platform(target.facts.platform));
  if (readOnly !== undefined) return { code: 'persistence-unavailable', detail: readOnly };
  try {
    const probe = await runAsRoot(target.access, ['true']);
    if (probe.exitCode !== 0) {
      return { code: 'persistence-unavailable', detail: `running a command as root failed: ${probe.stderr.trim() || `exit code ${probe.exitCode}`}` };
    }
    return undefined;
  } catch (error) {
    if (error instanceof HostError && error.code === 'sudo-not-allowed') {
      return { code: 'persistence-unavailable', detail: `sudo allows only nft here, and the files nft loads at boot need root to change. ${error.detail}` };
    }
    throw error;
  }
}

/** The file the nftables service loads, from its command line; else a known path that exists. */
async function findMainConfig(target: PersistTarget): Promise<Pick<PersistenceStatus, 'mainConfig' | 'source' | 'serviceEnabled'>> {
  if (target.facts.systemd) {
    const shown = await target.executor.exec(['systemctl', 'show', '-p', 'ExecStart', '--value', 'nftables.service']);
    const path = /argv\[\]=\S*nft\s(?:.*\s)?-f\s+(\S+)/.exec(shown.stdout)?.[1];
    if (path !== undefined) {
      const state = await target.executor.exec(['systemctl', 'is-enabled', 'nftables.service']);
      return { mainConfig: path, source: 'service', serviceEnabled: state.stdout.trim() === 'enabled' };
    }
  }
  const found = await target.executor.exec(['sh', '-c', 'for f in "$@"; do [ -e "$f" ] && { echo "$f"; exit 0; }; done; exit 1', 'sh', ...KNOWN_CONFIGS]);
  const path = found.stdout.trim();
  return found.exitCode === 0 && path !== '' ? { mainConfig: path, source: 'guess', serviceEnabled: undefined } : { mainConfig: undefined, source: 'none', serviceEnabled: undefined };
}
