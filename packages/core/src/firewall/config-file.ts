// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { diffLines } from '../diff.ts';
import { COUNTRY_SETS_FILE } from '../geoip/country-sets.ts';
import { normalizedTable } from './history.ts';
import type { Family } from './nft-json.ts';
import { elementParts, splitList } from './set-elements.ts';
import { chains, definitionTable, type EditableChain, type EditableTable } from './table-edit.ts';

/**
 * nft's configuration files as nft reads them, so that hopdeck changes a
 * table where a file defines it and leaves the rest as it was written: its
 * variables, comments and layout, other tables, includes.
 */

/** A statement of an nft file: a command, a rule, a line of a block, or a block with what is in it. */
export interface NftStatement {
  /** Where its text starts and ends in the file, without the ";" or line break that ends it. */
  start: number;
  end: number;
  text: string;
  /** For a block (table, chain, set, ...): where its "{" and "}" are, and its statements. */
  block?: { open: number; close: number; body: NftStatement[] };
}

export class NftSyntaxError extends Error {
  override name = 'NftSyntaxError';
}

export const FAMILIES: readonly Family[] = ['ip', 'ip6', 'inet', 'arp', 'bridge', 'netdev'];

/** What opens a block rather than an anonymous set or map in a rule. */
const BLOCK_HEADER = /^(?:(?:add|create)\s+)?(?:table|chain|set|map|flowtable|counter|quota|limit|secmark|synproxy|tunnel|ct\s+(?:helper|timeout|expectation))\s+\S/;

/** Reads a file's statements; throws NftSyntaxError where braces or quotes do not match. */
export function parseNft(text: string): NftStatement[] {
  const { statements, close } = body(text, 0, false);
  if (close < text.length) throw new NftSyntaxError(`line ${lineOf(text, close)}: "}" closes nothing`);
  return statements;
}

function body(text: string, from: number, nested: boolean): { statements: NftStatement[]; close: number } {
  const statements: NftStatement[] = [];
  let at = from;
  for (;;) {
    at = skipBlank(text, at);
    if (at >= text.length) {
      if (nested) throw new NftSyntaxError(`line ${lineOf(text, from - 1)}: "{" is not closed`);
      return { statements, close: text.length };
    }
    if (text[at] === '}') return { statements, close: at };
    const read = statement(text, at);
    statements.push(read.statement);
    at = read.next;
  }
}

/** Past white space, ";", comments and line continuations. */
function skipBlank(text: string, from: number): number {
  let at = from;
  while (at < text.length) {
    const char = text[at]!;
    if (char === '#') at = lineEnd(text, at);
    else if (/[\s;]/.test(char)) at += 1;
    else if (char === '\\' && /^\\\r?\n/.test(text.slice(at, at + 3))) at += text[at + 1] === '\r' ? 3 : 2;
    else break;
  }
  return at;
}

function statement(text: string, start: number): { statement: NftStatement; next: number } {
  let at = start;
  let depth = 0;
  let end = start;
  while (at < text.length) {
    const char = text[at]!;
    if (char === '"') {
      const quote = text.indexOf('"', at + 1);
      if (quote === -1) throw new NftSyntaxError(`line ${lineOf(text, at)}: a string is not closed`);
      at = quote + 1;
      end = at;
      continue;
    }
    if (char === '#') {
      at = lineEnd(text, at);
      continue;
    }
    if (char === '\\' && /^\\\r?\n/.test(text.slice(at, at + 3))) {
      at += text[at + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (char === '{') {
      if (depth === 0 && BLOCK_HEADER.test(words(text.slice(start, at)).join(' '))) {
        const inner = body(text, at + 1, true);
        return { statement: { start, end: inner.close + 1, text: text.slice(start, inner.close + 1), block: { open: at, close: inner.close, body: inner.statements } }, next: inner.close + 1 };
      }
      depth += 1;
    } else if (char === '}') {
      // The end of the block the statement is in.
      if (depth === 0) break;
      depth -= 1;
    } else if ((char === '\n' || char === ';') && depth === 0) {
      break;
    }
    at += 1;
    if (!/\s/.test(char)) end = at;
  }
  if (depth !== 0) throw new NftSyntaxError(`line ${lineOf(text, start)}: braces do not match`);
  return { statement: { start, end, text: text.slice(start, end) }, next: at };
}

/** A statement's words, without comments and line continuations; a quoted string is one word. */
export function words(text: string): string[] {
  const code = text.replace(/\\\r?\n/g, ' ').replace(/("[^"]*")|#[^\n]*/g, (match, quoted: string | undefined) => quoted ?? '');
  return code.match(/"[^"]*"|[^\s;]+/g) ?? [];
}

function unquote(word: string): string {
  return /^".*"$/.test(word) ? word.slice(1, -1) : word;
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end;
}

function lineStart(text: string, at: number): number {
  return text.lastIndexOf('\n', at - 1) + 1;
}

function lineOf(text: string, at: number): number {
  return text.slice(0, Math.max(0, at)).split('\n').length;
}

/** The table a block statement defines. */
export function tableOf(text: string, statement: NftStatement): { family: Family; name: string } | undefined {
  if (statement.block === undefined) return undefined;
  const head = words(text.slice(statement.start, statement.block.open));
  const rest = head[0] === 'add' || head[0] === 'create' ? head.slice(1) : head;
  if (rest[0] !== 'table') return undefined;
  if (rest.length === 2) return { family: 'ip', name: unquote(rest[1]!) };
  if (rest.length === 3 && FAMILIES.includes(rest[1] as Family)) return { family: rest[1] as Family, name: unquote(rest[2]!) };
  return undefined;
}

/** A named object a block statement inside a table defines: "chain input", "set blocked", "ct helper ftp". */
function objectOf(text: string, statement: NftStatement): { kind: string; name: string } | undefined {
  if (statement.block === undefined) return undefined;
  const head = words(text.slice(statement.start, statement.block.open));
  if (head[0] === 'ct' && head.length === 3) return { kind: `ct ${head[1]}`, name: unquote(head[2]!) };
  if (head.length === 2) return { kind: head[0]!, name: unquote(head[1]!) };
  return undefined;
}

/** The include statements of a file and the paths they name, as written (globs included). */
export function includesOf(text: string, statements: readonly NftStatement[]): { statement: NftStatement; path: string }[] {
  return statements.flatMap((statement) => {
    const head = words(statement.text);
    return head[0] === 'include' && head.length === 2 && /^".*"$/.test(head[1]!) ? [{ statement, path: unquote(head[1]!) }] : [];
  });
}

/** One file of the configuration that loads at boot, as hopdeck read it. */
export interface ConfigFile {
  path: string;
  text: string;
  statements: NftStatement[];
  /** The files each include statement loads, by the statement's start, in the order nft loads them. */
  included: Map<number, ConfigFile[]>;
}

/** The top-level statements of the configuration in the order nft reads them, includes followed. */
export function loadOrder(file: ConfigFile): { file: ConfigFile; statement: NftStatement }[] {
  const order: { file: ConfigFile; statement: NftStatement }[] = [];
  for (const statement of file.statements) {
    const included = file.included.get(statement.start);
    if (included !== undefined) for (const child of included) order.push(...loadOrder(child));
    else order.push({ file, statement });
  }
  return order;
}

/** Where the configuration defines a table, and what keeps hopdeck from changing it there. */
export interface TableSite {
  /** The file and the table's block; undefined when no file defines the table. */
  file: ConfigFile | undefined;
  statement: NftStatement | undefined;
  /** Why the table cannot be changed where it is defined, in English, for the error detail. */
  problem?: string;
}

/**
 * Finds the one block that defines a table. An empty block (`table inet
 * filter {}`) and `delete`, `destroy` or `flush table` commands only make sure
 * the table starts afresh; a second block with content, an include inside
 * the table, or commands that add to it from outside, as `add rule inet
 * filter input ...`, mean the table is made in several places. hopdeck's own
 * file of countries' networks, which fills sets the table declares, does not.
 */
export function findTableInConfig(root: ConfigFile, family: Family, name: string): TableSite {
  const blocks: { file: ConfigFile; statement: NftStatement }[] = [];
  const commands: string[] = [];
  for (const { file, statement } of loadOrder(root)) {
    if (file.path === COUNTRY_SETS_FILE) continue;
    const table = tableOf(file.text, statement);
    if (table !== undefined) {
      if (table.family === family && table.name === name && statement.block!.body.length > 0) blocks.push({ file, statement });
      continue;
    }
    const touched = commandTable(statement.text);
    if (touched !== undefined && touched.family === family && touched.name === name && !touched.harmless) commands.push(`${file.path}: ${statement.text.trim()}`);
  }
  const label = `${family} ${name}`;
  if (commands.length > 0) {
    return { file: blocks[0]?.file, statement: blocks[0]?.statement, problem: `${label} is also changed by commands outside its block, which hopdeck cannot follow: ${commands.slice(0, 3).join('; ')}` };
  }
  if (blocks.length > 1) {
    return { file: blocks[0]!.file, statement: blocks[0]!.statement, problem: `${label} is defined in ${blocks.length} places: ${blocks.map(({ file, statement }) => `${file.path} line ${lineOf(file.text, statement.start)}`).join(', ')}` };
  }
  const found = blocks[0];
  if (found !== undefined && hasInclude(found.statement)) {
    return { file: found.file, statement: found.statement, problem: `${label} in ${found.file.path} includes other files inside its block` };
  }
  return { file: found?.file, statement: found?.statement };
}

function hasInclude(statement: NftStatement): boolean {
  return (statement.block?.body ?? []).some((inner) => words(inner.text)[0] === 'include' || hasInclude(inner));
}

/** The table a command outside any block names: `add rule inet filter input ...`; harmless ones only reset it. */
function commandTable(text: string): { family: Family; name: string; harmless: boolean } | undefined {
  const head = words(text);
  if (!['add', 'create', 'insert', 'replace', 'delete', 'destroy', 'flush', 'reset', 'rename'].includes(head[0] ?? '')) return undefined;
  const object = head[1];
  if (object === undefined || object === 'ruleset') return undefined;
  let at = 2;
  if (object === 'ct') at = 3;
  const family = FAMILIES.includes(head[at] as Family) ? (head[at] as Family) : 'ip';
  if (FAMILIES.includes(head[at] as Family)) at += 1;
  const name = head[at];
  if (name === undefined) return undefined;
  const harmless = object === 'table' && ['add', 'create', 'delete', 'destroy', 'flush'].includes(head[0]!);
  return { family, name: unquote(name), harmless };
}

/** The variables nft knows where a table's block begins: define, redefine and undefine before it, in order. */
export function definesBefore(root: ConfigFile, site: { file: ConfigFile; statement: NftStatement }): string[] {
  const defines: string[] = [];
  for (const { file, statement } of loadOrder(root)) {
    if (file === site.file && statement === site.statement) break;
    if (['define', 'redefine', 'undefine'].includes(words(statement.text)[0] ?? '')) defines.push(statement.text.trim());
  }
  return defines;
}

/**
 * nft input that loads a table's block from a file under another name,
 * dormant: its base chains hook into nothing, so it filters no packet. Read
 * back, it tells what the file's table is, to compare with the live one.
 */
export function dormantCopy(text: string, statement: NftStatement, family: Family, name: string, defines: readonly string[]): string {
  const { open, close, body } = statement.block!;
  // The table's own flags would replace "dormant": the copy leaves them out, and ownLinesMatch() compares them.
  let inner = '';
  let at = open + 1;
  for (const inside of body) {
    if (inside.block !== undefined || words(inside.text)[0] !== 'flags') continue;
    inner += text.slice(at, inside.start);
    at = inside.end;
  }
  inner += text.slice(at, close);
  return `${defines.map((define) => `${define}\n`).join('')}table ${family} ${name} {\n\tflags dormant\n${inner}\n}\n`;
}

/**
 * Whether the table's own lines in the file, its comment and flags, say what
 * a listing of the table says; dormantCopy() leaves them out of the copy.
 */
export function ownLinesMatch(text: string, statement: NftStatement, listing: string, family: Family, name: string): boolean {
  const table = definitionTable(listing, family, name);
  if (table === undefined) return false;
  const listed = table.parts.flatMap((part, index) => (part.kind === 'line' && index > 0 && index < table.parts.length - 1 && part.text.trim() !== '' ? [norm(part.text)] : []));
  const written = new Layout(text, statement).parts().others.map((other) => norm(other.text));
  return listed.length === written.length && listed.every((line) => written.includes(line));
}

/**
 * A statement on one line, as the editor shows a rule: comments and line
 * continuations taken out, runs of white space outside strings made one.
 */
export function oneLine(text: string): string {
  let out = '';
  for (let at = 0; at < text.length; ) {
    const char = text[at]!;
    if (char === '"') {
      const end = text.indexOf('"', at + 1);
      const quote = end === -1 ? text.slice(at) : text.slice(at, end + 1);
      out += quote;
      at += quote.length;
    } else if (char === '#') {
      at = lineEnd(text, at);
    } else if (char === '\\' && /^\\\r?\n/.test(text.slice(at, at + 3))) {
      if (!out.endsWith(' ')) out += ' ';
      at += text[at + 1] === '\r' ? 3 : 2;
    } else if (/\s/.test(char)) {
      if (!out.endsWith(' ')) out += ' ';
      at += 1;
    } else {
      out += char;
      at += 1;
    }
  }
  return out.trim();
}

/** The rules of each chain of a table's block, by chain name, in order, one line each. */
export function fileRules(text: string, statement: NftStatement): Map<string, string[]> {
  return new Map(new Layout(text, statement).parts().chains.map((chain) => [chain.name, chain.rules.map((rule) => oneLine(rule.text))]));
}

/** A variable nft knows: its name without "$", and its value as written. */
export interface NftVariable {
  name: string;
  value: string;
}

/** The variables that define, redefine and undefine statements leave, in the order first defined. */
export function variablesOf(defines: readonly string[]): NftVariable[] {
  const variables = new Map<string, string>();
  for (const statement of defines) {
    const match = /^(define|redefine|undefine)\s+([A-Za-z_][A-Za-z0-9_.-]*)\s*(?:=\s*([\s\S]*))?$/.exec(oneLine(statement));
    if (match === null) continue;
    if (match[1] === 'undefine') variables.delete(match[2]!);
    else variables.set(match[2]!, (match[3] ?? '').trim());
  }
  return [...variables].map(([name, value]) => ({ name, value }));
}

/** What a change of a file comes to: its new text, or why hopdeck will not write it. */
export type FileEdit = { text: string; problem?: undefined } | { problem: string; text?: undefined };

/**
 * The file with the table changed from `base` (as nft listed it before the
 * change) to `after` (its new definition), touching only what differs:
 * rules, sets and chains left alone keep their text as written, with their
 * variables and comments. The file's table must load as `base` does, rule
 * for rule, which the caller checks; the result is checked again in turn.
 */
export function editTableInFile(text: string, statement: NftStatement, family: Family, name: string, base: string, after: string, shown?: string): FileEdit {
  const before = definitionTable(base, family, name);
  const next = definitionTable(after, family, name);
  if (before === undefined || next === undefined) return { problem: `hopdeck could not read the table ${family} ${name}` };
  // The rules as the editor showed them, as the file has them: what is the same there is left alone.
  const seen = shown === undefined ? undefined : definitionTable(shown, family, name);
  const layout = new Layout(text, statement);
  const edits = new Edits(text);
  const file = layout.parts();

  // The table's own lines: its comment, its flags.
  const ownLines = (table: EditableTable) =>
    table.parts.flatMap((part, index) => (part.kind === 'line' && index > 0 && index < table.parts.length - 1 && part.text.trim() !== '' ? [norm(part.text)] : []));
  const [had, has] = [ownLines(before), ownLines(next)];
  for (const line of had.filter((line) => !has.includes(line))) {
    const found = file.others.find((other) => norm(other.text) === line);
    if (found === undefined) return { problem: `"${line}" of ${family} ${name} is not where hopdeck looked for it in the file` };
    edits.remove(found);
  }
  const added = has.filter((line) => !had.includes(line));
  if (added.length > 0) edits.insert(layout.afterOpening(statement), added.map((line) => layout.indent(1) + line));

  // Named objects: sets, maps, counters, ...
  const blocksOf = (table: EditableTable) => new Map(table.parts.flatMap((part) => (part.kind === 'block' ? [[`${part.block.kind} ${part.block.name}`, part.block.lines]] : [])));
  const [oldBlocks, newBlocks] = [blocksOf(before), blocksOf(next)];
  // New ones go after the last there is, or else after the table's comment and flags.
  const lastBlock = file.blocks.at(-1)?.statement ?? file.others.filter((other) => has.includes(norm(other.text))).at(-1);
  for (const [key, lines] of newBlocks) {
    const old = oldBlocks.get(key);
    const there = file.blocks.find((block) => block.key === key);
    if (old !== undefined && there === undefined) return { problem: `${key} of ${family} ${name} is not in the file's table` };
    if (old !== undefined && normalizedTable(old.join('\n')) === normalizedTable(lines.join('\n'))) continue;
    const rendered = lines.map((line) => layout.listingLine(line));
    if (there !== undefined) edits.replace(there.statement, rendered.join('\n').trimStart());
    else {
      edits.insert(lastBlock === undefined ? layout.afterOpening(statement) : layout.afterStatement(lastBlock), rendered);
    }
  }
  for (const key of oldBlocks.keys()) {
    if (newBlocks.has(key)) continue;
    const there = file.blocks.find((block) => block.key === key);
    if (there === undefined) return { problem: `${key} of ${family} ${name} is not in the file's table` };
    edits.remove(there.statement);
  }

  // Chains: their type, hook and policy, and their rules one by one.
  const [oldChains, newChains] = [chains(before), chains(next)];
  for (const chain of newChains) {
    const old = oldChains.find((candidate) => candidate.name === chain.name);
    const there = file.chains.find((candidate) => candidate.name === chain.name);
    if (old === undefined) {
      const anchor = file.chains.at(-1)?.statement ?? lastBlock;
      edits.insert(anchor === undefined ? layout.afterOpening(statement) : layout.afterStatement(anchor), renderChain(chain).map((line) => layout.listingLine(line)));
      continue;
    }
    if (there === undefined) return { problem: `chain ${chain.name} of ${family} ${name} is not in the file's table` };
    const showed = seen === undefined ? undefined : chains(seen).find((candidate) => candidate.name === chain.name);
    const problem = editChain(layout, edits, there, old, chain, showed !== undefined && showed.rules.length === old.rules.length ? showed.rules : undefined);
    if (problem !== undefined) return { problem: `chain ${chain.name} of ${family} ${name}: ${problem}` };
  }
  for (const chain of oldChains) {
    if (newChains.some((candidate) => candidate.name === chain.name)) continue;
    const there = file.chains.find((candidate) => candidate.name === chain.name);
    if (there === undefined) return { problem: `chain ${chain.name} of ${family} ${name} is not in the file's table` };
    edits.remove(there.statement);
  }
  return { text: edits.apply() };
}

/** The statements before rules in a chain block. */
const CHAIN_HEADER = ['type', 'policy', 'comment', 'devices', 'flags'];
const VARIABLES = ['define', 'redefine', 'undefine'];

function editChain(layout: Layout, edits: Edits, there: FileChain, old: EditableChain, chain: EditableChain, shown: EditableChain['rules'] | undefined): string | undefined {
  if (there.rules.length !== old.rules.length) return `the file has ${there.rules.length} rules where ${old.rules.length} are live`;
  const rulesIndent = layout.statementIndent(there.rules[0] ?? there.header[0]) ?? layout.indent(2);

  let anchor: Anchor = { after: there.statement };
  if (old.header.map(norm).join('\n') !== chain.header.map(norm).join('\n')) {
    const header = chain.header.map((line) => line.trim());
    if (there.header.length === 0) edits.insert(layout.afterOpening(there.statement), header.map((line) => rulesIndent + line));
    else {
      const first = there.header[0]!;
      const last = there.header.at(-1)!;
      if (there.rules.some((rule) => rule.start > first.start && rule.start < last.start)) return 'its rules and its type or policy are mixed';
      edits.replaceRange(first.start, layout.pastSemicolon(last), header.join(`\n${rulesIndent}`));
    }
  }
  if (there.header.length > 0) anchor = { statement: there.header.at(-1)! };

  const text = (rules: readonly { text: string }[]) => (rules.length === 0 ? '' : `${rules.map((rule) => normalizedTable(rule.text)).join('\n')}\n`);
  let oldIndex = 0;
  let newIndex = 0;
  let removed: number[] = [];
  let added: string[] = [];
  const flush = () => {
    const paired = Math.min(removed.length, added.length);
    for (let pair = 0; pair < paired; pair += 1) edits.replace(there.rules[removed[pair]!]!, fileRule(added[pair]!));
    for (const index of removed.slice(paired)) edits.remove(there.rules[index]!);
    const rest = added.slice(paired);
    if (rest.length > 0) {
      const after = paired > 0 ? { statement: there.rules[removed[paired - 1]!]! } : anchor;
      const at = after.statement !== undefined ? layout.afterStatement(after.statement) : layout.afterOpening(after.after!);
      edits.insert(at, rest.map((rule) => rulesIndent + fileRule(rule)));
    }
    if (paired > 0) anchor = { statement: there.rules[removed[paired - 1]!]! };
    removed = [];
    added = [];
  };
  for (const line of diffLines(text(shown ?? old.rules), text(chain.rules))) {
    if (line.kind === 'remove') {
      removed.push(oldIndex);
      oldIndex += 1;
    } else if (line.kind === 'add') {
      added.push(chain.rules[newIndex]!.text);
      newIndex += 1;
    } else {
      flush();
      anchor = { statement: there.rules[oldIndex]! };
      oldIndex += 1;
      newIndex += 1;
    }
  }
  flush();
  return undefined;
}

type Anchor = { statement: NftStatement; after?: undefined } | { after: NftStatement; statement?: undefined };

/**
 * The file with the table's block replaced whole by `after`, as nft lists the
 * table: what the block held as written, variables and comments, is gone.
 */
export function replaceTableInFile(text: string, statement: NftStatement, after: string): string {
  const layout = new Layout(text, statement);
  const edits = new Edits(text);
  edits.replace(statement, renderListing(after, layout).join('\n').trimStart());
  return edits.apply();
}

/** The file with the table's block taken out. */
export function removeTableFromFile(text: string, statement: NftStatement): string {
  const edits = new Edits(text);
  edits.remove(statement);
  return edits.apply();
}

/** A file's text with a table added at its end, as nft lists the table. */
export function appendTable(text: string, after: string): string {
  const table = renderListing(after).join('\n');
  if (text.trim() === '') return `${table}\n`;
  return `${text.replace(/\n*$/, '')}\n\n${table}\n`;
}

/**
 * The file with elements added to and removed from a set or map, in its
 * `elements = { ... }` as written; the elements it keeps keep their text.
 * A problem where an element to remove is not written there as nft lists it.
 */
export function editElementsInFile(
  text: string,
  statement: NftStatement,
  kind: 'set' | 'map',
  set: string,
  add: readonly string[],
  remove: readonly string[],
): FileEdit {
  const layout = new Layout(text, statement);
  const block = layout.parts().blocks.find((candidate) => candidate.key === `${kind} ${set}`)?.statement;
  if (block === undefined) return { problem: `the file's table has no ${kind} ${set}` };
  const map = kind === 'map';
  const key = (element: string) => elementParts(element.replace(/\s+/g, ' ').trim(), map).key;
  const elements = block.block!.body.find((inner) => /^elements\s*=/.test(inner.text));
  const open = elements === undefined ? -1 : elements.text.indexOf('{');
  const close = elements === undefined ? -1 : elements.text.lastIndexOf('}');
  const written = elements === undefined || open === -1 ? [] : splitList(elements.text.slice(open + 1, close));
  const removing = new Set(remove.map(key));
  const missing = [...removing].filter((value) => !written.some((element) => key(element) === value));
  if (missing.length > 0) return { problem: `${missing.join(', ')} is not written in ${kind} ${set} of the file as nft lists it` };
  const kept = written.filter((element) => !removing.has(key(element)));
  const all = [...kept, ...add];
  const edits = new Edits(text);
  const statementText = all.length === 0 ? undefined : elementsStatement(all, elements?.text.includes('\n') ?? all.length > 4, layout.statementIndent(elements) ?? layout.indent(2));
  if (elements !== undefined) {
    if (statementText === undefined) edits.remove(elements);
    else edits.replace(elements, statementText);
  } else if (statementText !== undefined) {
    const closing = layout.beforeClosing(block);
    if (!/^[ \t]*$/.test(text.slice(closing, block.block!.close))) return { problem: `${kind} ${set} of the file closes on a line with other text` };
    edits.insert(closing, [layout.indent(2) + statementText]);
  }
  return { text: edits.apply() };
}

function elementsStatement(elements: readonly string[], multiline: boolean, indent: string): string {
  if (!multiline) return `elements = { ${elements.join(', ')} }`;
  return `elements = {\n${elements.map((element, index) => `${indent}\t${element}${index < elements.length - 1 ? ',' : ''}`).join('\n')}\n${indent}}`;
}

function renderChain(chain: EditableChain): string[] {
  return [chain.opening, ...chain.header, ...chain.rules.map((rule) => `\t\t${rule.text}`), '\t}'];
}

/** A table as nft lists it, as lines for a file: counters from zero, elements without their countdown. */
function renderListing(listing: string, layout?: Layout): string[] {
  return listing
    .replace(/\n+$/, '')
    .split('\n')
    .filter((line, index, all) => line.trim() !== '' || (index > 0 && index < all.length - 1))
    .map((line) => (layout === undefined ? fileRule(line) : layout.listingLine(line, 0)));
}

/** A rule (or a line of a listing) as a file should have it: a counter starts from zero anyway. */
function fileRule(rule: string): string {
  return rule
    .replace(/counter packets \d+ bytes \d+/g, 'counter')
    .replace(/ used \d+ \w*bytes/g, '')
    .replace(/ expires [\w.]+/g, '');
}

/** A table's line compared as nft means it: spaces collapsed, no ";" at its end. */
function norm(line: string): string {
  return line.replace(/\s+/g, ' ').replace(/\s*;\s*$/, '').trim();
}

interface FileChain {
  name: string;
  statement: NftStatement;
  header: NftStatement[];
  rules: NftStatement[];
}

/** A table's block in a file: where its parts are, and how its lines are indented. */
class Layout {
  readonly #text: string;
  readonly #table: NftStatement;
  readonly #unit: string;
  readonly #base: string;

  constructor(text: string, table: NftStatement) {
    this.#text = text;
    this.#table = table;
    this.#base = this.statementIndent(table) ?? '';
    const first = table.block!.body.find((inner) => this.statementIndent(inner) !== undefined);
    const inner = first === undefined ? undefined : this.statementIndent(first);
    this.#unit = inner !== undefined && inner.startsWith(this.#base) && inner.length > this.#base.length ? inner.slice(this.#base.length) : '\t';
  }

  parts(): { chains: FileChain[]; blocks: { key: string; statement: NftStatement }[]; others: NftStatement[] } {
    const chains: FileChain[] = [];
    const blocks: { key: string; statement: NftStatement }[] = [];
    const others: NftStatement[] = [];
    for (const inner of this.#table.block!.body) {
      const object = objectOf(this.#text, inner);
      if (object === undefined) {
        if (!VARIABLES.includes(words(inner.text)[0] ?? '')) others.push(inner);
        continue;
      }
      if (object.kind !== 'chain') {
        blocks.push({ key: `${object.kind} ${object.name}`, statement: inner });
        continue;
      }
      const statements = inner.block!.body.filter((line) => !VARIABLES.includes(words(line.text)[0] ?? ''));
      const header = statements.filter((line) => CHAIN_HEADER.includes(words(line.text)[0] ?? ''));
      chains.push({ name: object.name, statement: inner, header, rules: statements.filter((line) => !header.includes(line)) });
    }
    return { chains, blocks, others };
  }

  /** The white space before a statement when it starts its line; undefined when it does not. */
  statementIndent(statement: NftStatement | undefined): string | undefined {
    if (statement === undefined) return undefined;
    const before = this.#text.slice(lineStart(this.#text, statement.start), statement.start);
    return /^[ \t]*$/.test(before) ? before : undefined;
  }

  /** The indentation `depth` levels into the table. */
  indent(depth: number): string {
    return this.#base + this.#unit.repeat(depth);
  }

  /** A line of a listing, nft's tabs turned into the file's indentation. */
  listingLine(line: string, extra = 0): string {
    const tabs = /^\t*/.exec(line)![0].length;
    return this.indent(tabs + extra) + fileRule(line.slice(tabs));
  }

  /** Where text goes to follow a statement: after its line. */
  afterStatement(statement: NftStatement): number {
    const end = lineEnd(this.#text, this.pastSemicolon(statement));
    return end === this.#text.length ? end : end + 1;
  }

  /** After the line that opens a block. */
  afterOpening(statement: NftStatement): number {
    const end = lineEnd(this.#text, statement.block!.open);
    return end === this.#text.length ? end : end + 1;
  }

  /** Before the line that closes a block. */
  beforeClosing(statement: NftStatement): number {
    return lineStart(this.#text, statement.block!.close);
  }

  /** The end of a statement with its ";", if one follows. */
  pastSemicolon(statement: NftStatement): number {
    const rest = /^[ \t]*;/.exec(this.#text.slice(statement.end));
    return rest === null ? statement.end : statement.end + rest[0].length;
  }
}

/** Changes of a text by offsets into it, applied all at once. */
class Edits {
  readonly #text: string;
  readonly #changes: { start: number; end: number; text: string; order: number }[] = [];

  constructor(text: string) {
    this.#text = text;
  }

  replace(statement: NftStatement, text: string): void {
    this.replaceRange(statement.start, statement.end, text);
  }

  replaceRange(start: number, end: number, text: string): void {
    this.#changes.push({ start, end, text, order: this.#changes.length });
  }

  /** Takes a statement out with its ";" and a comment after it, and its line when nothing else is on it. */
  remove(statement: NftStatement): void {
    const text = this.#text;
    const start = lineStart(text, statement.start);
    let end = statement.end;
    const rest = /^[ \t]*;?[ \t]*(#[^\n]*)?/.exec(text.slice(end))!;
    end += rest[0].length;
    const alone = /^[ \t]*$/.test(text.slice(start, statement.start)) && (end === text.length || text[end] === '\n' || text[end] === '\r');
    if (alone) this.replaceRange(start, Math.min(text.length, lineEnd(text, end) + 1), '');
    else this.replaceRange(statement.start, end, '');
  }

  /** Lines at `at`, which is the start of a line or the end of the text. */
  insert(at: number, lines: readonly string[]): void {
    const text = this.#text;
    const content = `${at === text.length && at > 0 && text[at - 1] !== '\n' ? '\n' : ''}${lines.join('\n')}\n`;
    this.#changes.push({ start: at, end: at, text: content, order: this.#changes.length });
  }

  apply(): string {
    // From the end, so offsets stay true; at one place, what replaces text goes before what is inserted there, in the order made.
    const sorted = [...this.#changes].sort((a, b) => b.start - a.start || (b.end - b.start) - (a.end - a.start) || b.order - a.order);
    let text = this.#text;
    for (const change of sorted) text = text.slice(0, change.start) + change.text + text.slice(change.end);
    return text;
  }
}
