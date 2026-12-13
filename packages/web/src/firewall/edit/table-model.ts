// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import {
  chainKey,
  chainPolicy,
  countrySetBlock,
  countrySetsIn,
  countrySetsNamed,
  editableTable,
  emptyRule,
  isCountrySet,
  newChain,
  newTable,
  renderRule,
  renderTable,
  ruleForm,
  withoutCountryElements,
  withPolicy,
  withVariables,
  type BaseChainSpec,
  type EditableBlock,
  type EditableChain,
  type EditableTable,
  type Family,
  type RuleForm,
  type TableFileSource,
  type TableNode,
} from '@hopdeck/core';
import { priorityText, ruleCounter, type RulesetModel } from '../ruleset/model.ts';

export interface RuleRow {
  /** Stable React key. */
  key: string;
  /** Handle of the live rule; undefined for a new one. */
  handle: number | undefined;
  text: string;
  /** undefined: the rule is edited as text. */
  form: RuleForm | undefined;
  status: 'same' | 'new' | 'edited';
}

export interface ChainState {
  chain: EditableChain;
  /** Where a base chain hooks in, as nft shows it; undefined for a regular chain. */
  base: { type: string | undefined; hook: string; priority: string | undefined } | undefined;
  policy: 'accept' | 'drop' | undefined;
  /** Added in the editor; not on the host yet. */
  isNew: boolean;
  rows: RuleRow[];
}

/** A named set or map of the table. */
export interface SetState {
  block: EditableBlock;
  /** Added in the editor; not on the host yet. */
  isNew: boolean;
  /** Changed in the editor. */
  edited?: boolean;
  /** Of a set of countries on the host: how many networks it holds. hopdeck fills it; the block here only declares it. */
  networks?: number;
}

/** What the editor starts from: the table on the host, or a new one. */
export interface EditorSource {
  table: EditableTable;
  chains: ChainState[];
  sets: SetState[];
  /** The definition the host has now; empty for a table being created. */
  original: string;
  creating: boolean;
  /** Named counters of the table. */
  counters: string[];
  counterOf(handle: number): { packets: number; bytes: number } | undefined;
  /** The file that defines the table, as hopdeck read it: its variables, and whether the rules shown are its. */
  file?: TableFileSource & { rulesShown: boolean };
}

/** How a new table starts. */
export interface NewTableSpec {
  template: 'empty' | 'host';
  /** The host template also lets SSH in. */
  ssh: boolean;
}

let nextKey = 0;
export const newRowKey = () => `new-${(nextKey += 1)}`;

/** The table as the host has it now; undefined when nft's listing lacks it. */
export function liveSource(model: RulesetModel, node: TableNode, file?: TableFileSource): EditorSource | undefined {
  const whole = editableTable(model.text, node.table.family, node.table.name);
  if (whole === undefined) return undefined;
  // Sets of countries are declared only: hopdeck alone fills them, and their networks would be most of the text.
  const networks = new Map<string, number>();
  const listed: EditableTable = {
    ...whole,
    parts: whole.parts.map((part) => {
      if (part.kind !== 'block' || part.block.kind !== 'set' || !isCountrySet(part.block.name, part.block.lines)) return part;
      const text = part.block.lines.join('\n');
      networks.set(part.block.name, countrySetsIn(text)[0]?.networks ?? 0);
      return { kind: 'block', block: { ...part.block, lines: withoutCountryElements(text).split('\n') } };
    }),
  };
  // The rules as the file writes them, with its variables, where the file is the live table rule for rule.
  const table = file?.rules === undefined ? listed : withFileRules(listed, file.rules);
  const rules = node.chains.flatMap((chain) => chain.rules);
  return {
    table,
    chains: initialChains(table, node, model, listed, file?.variables ?? []),
    sets: table.parts.flatMap((part): SetState[] => {
      if (part.kind !== 'block' || (part.block.kind !== 'set' && part.block.kind !== 'map')) return [];
      const held = networks.get(part.block.name);
      return [{ block: part.block, isNew: false, ...(held !== undefined && { networks: held }) }];
    }),
    original: renderTable(table),
    creating: false,
    counters: node.objects.filter((object) => object.kind === 'counter').map((object) => object.object.name),
    counterOf: (handle) => {
      const rule = rules.find((candidate) => candidate.handle === handle);
      return rule && ruleCounter(rule, node);
    },
    ...(file !== undefined && { file: { ...file, rulesShown: table !== listed } }),
  };
}

/** The table with each chain's rules as the file writes them, where the file has as many; the handles stay. */
function withFileRules(table: EditableTable, rules: Record<string, string[]>): EditableTable {
  const fits = table.parts.every((part) => part.kind !== 'chain' || rules[part.chain.name]?.length === part.chain.rules.length);
  if (!fits) return table;
  return {
    ...table,
    parts: table.parts.map((part) =>
      part.kind !== 'chain' ? part : { kind: 'chain', chain: { ...part.chain, rules: part.chain.rules.map((rule, index) => ({ handle: rule.handle, text: rules[part.chain.name]![index]! })) } },
    ),
  };
}

/** A table that does not exist yet, from one of the templates. */
export function newTableSource(family: Family, name: string, spec: NewTableSpec): EditorSource {
  return {
    table: newTable(family, name),
    chains: spec.template === 'host' ? [hostInput(family, spec.ssh)] : [],
    sets: [],
    original: '',
    creating: true,
    counters: [],
    counterOf: () => undefined,
  };
}

/** The families the host template is for. */
export const HOST_TEMPLATE_FAMILIES: readonly Family[] = ['inet', 'ip', 'ip6'];

/**
 * Incoming traffic is dropped, except replies to the host's own connections,
 * loopback, ping, IPv6 neighbour discovery and, optionally, SSH. ICMP errors
 * about existing connections count as related and pass too.
 */
function hostInput(family: Family, ssh: boolean): ChainState {
  const rule = (form: Partial<RuleForm>): RuleRow => {
    const full: RuleForm = { ...emptyRule(), ...form };
    return { key: newRowKey(), handle: undefined, text: renderRule(full, family), form: full, status: 'new' };
  };
  const rows = [
    rule({ ctState: ['established', 'related'] }),
    rule({ ctState: ['invalid'], action: { kind: 'drop' } }),
    rule({ inInterface: { value: 'lo', negate: false, byIndex: true } }),
  ];
  if (family !== 'ip6') rows.push(rule({ protocol: 'icmp', icmpType: 'echo-request' }));
  if (family !== 'ip') {
    rows.push(rule({ protocol: 'icmpv6', icmpType: 'echo-request, nd-router-solicit, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert' }));
  }
  if (ssh) rows.push(rule({ protocol: 'tcp', dstPort: { value: '22', negate: false }, comment: 'SSH' }));
  return addedChain('input', { type: 'filter', hook: 'input', priority: 'filter', policy: 'drop' }, rows);
}

/** A chain added in the editor. */
export function addedChain(name: string, base: BaseChainSpec | undefined, rows: RuleRow[] = []): ChainState {
  return {
    chain: newChain(name, base),
    base: base && { type: base.type, hook: base.hook, priority: base.priority },
    policy: base?.policy,
    isNew: true,
    rows,
  };
}

/** The chains of a table with their rules, ready for the visual editor. */
export function initialChains(table: EditableTable, node: TableNode, model: RulesetModel, listed: EditableTable = table, variables: readonly { name: string; value: string }[] = []): ChainState[] {
  // The forms come from the live rules and nft's text of them; a rule written with variables shows them in its form.
  const printed = new Map(listed.parts.flatMap((part) => (part.kind === 'chain' ? part.chain.rules.map((rule) => [rule.handle, rule.text] as const) : [])));
  return table.parts.flatMap((part) => {
    if (part.kind !== 'chain') return [];
    const json = node.chains.find((chain) => chain.chain.name === part.chain.name);
    const header = model.listing.chainHeaders.get(chainKey(node.table.family, node.table.name, part.chain.name));
    const hook = json?.chain.hook;
    return [
      {
        chain: part.chain,
        base: hook === undefined ? undefined : { type: json!.chain.type, hook, priority: priorityText(header, json!.chain) },
        policy: chainPolicy(part.chain),
        isNew: false,
        rows: part.chain.rules.map((rule, index) => {
          const live = json?.rules.find((candidate) => candidate.handle === rule.handle);
          const form = live === undefined ? undefined : ruleForm(live, printed.get(rule.handle) ?? rule.text);
          return {
            key: `h${rule.handle ?? `x${index}`}`,
            handle: rule.handle,
            text: rule.text,
            form: form === undefined || variables.length === 0 ? form : withVariables(form, rule.text, variables),
            status: 'same' as const,
          };
        }),
      },
    ];
  });
}

/** Whether hopdeck makes the set from countries that rules name. */
export function ofCountries({ block }: SetState): boolean {
  return block.kind === 'set' && isCountrySet(block.name, block.lines);
}

/**
 * The sets with those of countries as the rules now name them: declared for
 * a rule that names one the table lacks, gone with the last rule that did.
 * One no rule named when the editor opened (`start`) stays, as it was not
 * the editor that left it alone.
 */
export function withCountrySets(sets: readonly SetState[], chains: readonly ChainState[], start: readonly ChainState[]): SetState[] {
  const named = (states: readonly ChainState[]) => new Set(states.flatMap((state) => state.rows.flatMap((row) => countrySetsNamed(row.text))));
  const now = named(chains);
  const before = named(start);
  const kept = sets.filter((state) => !ofCountries(state) || now.has(state.block.name) || (!state.isNew && !before.has(state.block.name)));
  const missing = [...now].filter((name) => !kept.some((state) => state.block.name === name));
  return [...kept, ...missing.map((name) => ({ block: countrySetBlock(name), isNew: true }))];
}

/**
 * The definition the chains and sets describe, and the line of each rule in it
 * (1-based). Chains and sets missing from the lists were deleted; new sets go
 * before the first chain, new chains last.
 */
export function definitionOf(table: EditableTable, chains: ChainState[], sets: SetState[]): { text: string; lines: Map<string, number> } {
  const byName = new Map(chains.map((state) => [state.chain.name, state]));
  const keptSets = new Map(sets.filter((state) => !state.isNew).map((state) => [`${state.block.kind} ${state.block.name}`, state]));
  const output: string[] = [];
  const lines = new Map<string, number>();
  let setsPlaced = false;

  const write = (state: ChainState) => {
    const chain = state.policy === undefined ? state.chain : withPolicy(state.chain, state.policy);
    output.push(chain.opening, ...chain.header);
    for (const row of state.rows) {
      output.push(`\t\t${row.text}`);
      lines.set(row.key, output.length);
    }
    output.push('\t}');
  };
  // nft separates blocks with an empty line.
  const separate = () => {
    if (output.at(-1) === '\t}') output.push('');
  };
  const placeNewSets = (chainFollows: boolean) => {
    if (setsPlaced) return;
    setsPlaced = true;
    const added = sets.filter((state) => state.isNew);
    for (const state of added) {
      separate();
      output.push(...state.block.lines);
    }
    if (added.length > 0 && chainFollows) output.push('');
  };
  let skipEmpty = false;
  const skip = () => {
    // A deleted block takes the empty line before it along; the first one, the line after it.
    if (output.at(-1) === '') output.pop();
    else skipEmpty = true;
  };

  const closing = table.parts.length - 1;
  table.parts.forEach((part, index) => {
    if (part.kind === 'chain') placeNewSets(true);
    if (index === closing) {
      const added = chains.filter((candidate) => candidate.isNew);
      placeNewSets(added.length > 0);
      for (const state of added) {
        separate();
        write(state);
      }
    }
    const empty = part.kind === 'line' && part.text.trim() === '';
    if (empty && skipEmpty) {
      skipEmpty = false;
      return;
    }
    skipEmpty = false;
    if (part.kind === 'line') {
      output.push(part.text);
    } else if (part.kind === 'block') {
      const { kind, name, lines: blockLines } = part.block;
      const kept = keptSets.get(`${kind} ${name}`);
      if (kind !== 'set' && kind !== 'map') output.push(...blockLines);
      else if (kept !== undefined) output.push(...kept.block.lines);
      else skip();
    } else {
      const state = byName.get(part.chain.name);
      if (state !== undefined && !state.isNew) write(state);
      else skip();
    }
  });
  return { text: `${output.join('\n')}\n`, lines };
}
