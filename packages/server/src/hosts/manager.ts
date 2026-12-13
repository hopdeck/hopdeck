// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import type {
  AvailableKey,
  DeploymentView,
  HistoryState,
  HistoryVersionDetail,
  HostSettings,
  Platform,
  Executor,
  HostErrorCode,
  HostKeyCheck,
  HostKind,
  HostStatus,
  GeneratedKey,
  HostSummary,
  KeySetupResult,
  HostNetwork,
  HostRoute,
  KeyUse,
  PacketLogView,
  PersistenceStatus,
  PersistChoices,
  PersistResult,
  GeoIpConfig,
  GeoPlan,
  GeoSource,
  GeoSourceStatus,
  TableFileSource,
  Family,
  RulesetSnapshot,
  SshKeysView,
  TableChange,
  LiveState,
  TraceFilter,
  TraceView,
  UsedKey,
} from '@hopdeck/core';
import {
  blockingPolicies,
  COUNTRY_SET_COMMENT,
  countrySetsIn,
  countrySetsOfRuleset,
  GEOIP_SECTION_PREFIX,
  GEOIP_TABLE,
  geoProblems,
  geoSetFileOf,
  geoTable,
  geoUciChanges,
  sameGeoTable,
  tableText,
  type CountrySetPlace,
  type CountrySetRelease,
  type GeoDataset,
  type GeoHostCountrySet,
  type GeoHostState,
  type GeoTimerStatus,
  type GeoUpdatePlace,
} from '@hopdeck/core';
import { GeoData } from '../geoip/data.ts';
import { geoTimerStatus, installGeoTimer, readGeoConfig, removeGeoTimer, runGeoTimer, sshClient, writeGeoConfig, type GeoHostTarget } from '../geoip/host.ts';
import { cpuPercent, liveState, parseUsage, platform, USAGE_COMMAND, type CpuSample, type DhcpHost, type HostUsage, type UciChange, type UciConfig, type UciHistoryDetail, type UciHistoryState, type UciPlanView } from '@hopdeck/core';
import { HostError } from './errors.ts';
import { runAsRoot } from './privilege.ts';
import { Deployments, firewallReadOnly, type DeployLogEntry, type DeployTarget, type PrepareOptions } from '../firewall/deploy.ts';
import { UciHistory, type UciHistoryTarget } from '../openwrt/uci-history.ts';
import { automaticIncludes, configHash, dhcpHosts, readConfig, readInclude, UciPlans, type IncludeFile } from '../openwrt/uci-plans.ts';
import { History, type HistoryTarget } from '../firewall/history.ts';
import { journal } from './journal.ts';
import { Traces, type TraceOptions } from '../firewall/trace.ts';
import { readPacketLog } from '../firewall/packet-log.ts';
import { enableForwarding, readNetwork, readRoute } from './network.ts';
import { collectFacts } from './facts.ts';
import { HostKeys } from './host-keys.ts';
import { countrySetsLocation, enableService, fileContext, persistChange, persistenceStatus, planPersist, saveTable, tableLocation, tableSource, type PersistTarget } from '../firewall/persist.ts';
import { LocalExecutor } from './local.ts';
import { detectPrivilege, runNft, type NftAccess } from './privilege.ts';
import { isValidDestination, SshExecutor } from './ssh.ts';
import { KeyLogin } from './key-login.ts';
import { LoginGuard } from './login-guard.ts';
import { SessionExecutor, sshSessionsWanted } from './ssh-session.ts';
import { addIdentityToConfig } from './ssh-config.ts';
import { SshKeys, type KeySpec, type SshTarget } from './ssh-keys.ts';

interface Entry {
  id: string;
  kind: HostKind;
  name: string;
  destination?: string;
  executor: Executor;
  status: HostStatus;
  password?: string;
  /** Lifts the ownership rule; kept in memory only, so it ends with the session. */
  manualOverride: boolean;
  /** The last CPU reading, so the next one measures the time in between. */
  cpu?: CpuSample & { at: number };
  /** SSH only: a key hopdeck adds for this host (ssh -i), as hosts.json keeps it. */
  identityFile?: string | undefined;
}

/** What hosts.json stores: SSH hosts only; localhost and the sandbox are built in. */
interface StoredHost {
  id: string;
  destination: string;
  name?: string;
  /** A key hopdeck adds for this host, apart from ~/.ssh/config. */
  identityFile?: string;
}

export interface HostManagerOptions {
  /** Where hosts.json lives, e.g. ~/.config/hopdeck. */
  configDir: string;
  /** Directory for SSH ControlMaster sockets. */
  controlDir: string;
  /** An ssh config file used instead of ~/.ssh/config. */
  sshConfigFile?: string | undefined;
  /** Where keys generated in the panel go, instead of ~/.ssh (HOPDECK_SSH_DIR). */
  sshDir?: string | undefined;
  /** The sandbox host, when one runs: its executor, and where it keeps hopdeck's files (Sandbox.directory). */
  sandbox?: { executor: Executor; directory: string };
  /** Who runs hopdeck, and on which computer; recorded as the author of changes. Defaults to this process's user and machine. */
  operator?: { user: string; computer: string };
  /** Replaces the SSH executor, for tests; `shared: false` asks for a connection that shares nothing. */
  createSshExecutor?: (destination: string, options?: { shared: boolean; identityFile?: string | undefined }) => Executor;
  /** Seconds until a host rolls back an unconfirmed change. */
  rollbackSeconds?: number;
  /** Replaces host key handling, for tests. */
  hostKeys?: HostKeys;
  /** Replaces the keys and agent ssh uses, for tests; started by open(). */
  sshKeys?: SshKeys;
  /** Replaces the countries' address data, for tests; by default kept in configDir/geoip. */
  geoData?: GeoData;
}

/** How old a source's data may be before the panel's hourly look fetches it again. */
const GEO_MAX_AGE_MS = 20 * 60 * 60_000;

type Release = { source: GeoSource; version: string };

function sameRelease(release: Release | undefined, dataset: GeoDataset): boolean {
  return release?.source === dataset.source && release.version === dataset.version;
}

function releaseNow(dataset: Release): Release & { at: string } {
  return { source: dataset.source, version: dataset.version, at: new Date().toISOString() };
}

/** What a set of countries was made from, as far as the host's GeoIP settings know. */
function releaseOf(config: GeoIpConfig, place: CountrySetPlace): CountrySetRelease | undefined {
  return config.sets?.find((set) => set.family === place.family && set.table === place.table && set.name === place.name);
}

/** The settings with the releases of the sets of countries in the tables a change touched: those it filled, and those it left. */
function withReleases(config: GeoIpConfig, view: DeploymentView): GeoIpConfig {
  const touched = view.tables.filter((table) => table.action !== 'elements');
  const { sets = [], ...rest } = config;
  const next = sets.filter((set) => !touched.some((table) => table.family === set.family && table.name === set.table));
  for (const table of touched) {
    for (const { name } of countrySetsIn(table.after ?? '')) {
      const place: CountrySetPlace = { family: table.family, table: table.name, name };
      const filled = view.countrySets?.sets.some((set) => set.family === place.family && set.table === place.table && set.name === name) === true;
      const known = filled ? { ...place, ...releaseNow(view.countrySets!) } : releaseOf(config, place);
      if (known !== undefined) next.push(known);
    }
  }
  return next.length === 0 ? rest : { ...rest, sets: next };
}

/** A plan that changes no rule and no network: every release since has the same. */
function nothingChanges(view: DeploymentView): boolean {
  return view.tables.every((table) => table.script === '');
}

/** Bad input for a new host: an invalid or duplicate destination, a name too long. */
export class InvalidHostError extends Error {
  override name = 'InvalidHostError';
}

/** The request does not fit the host's current state, e.g. a password it does not need. */
export class HostStateError extends Error {
  override name = 'HostStateError';
}

export class HostManager {
  readonly #options: HostManagerOptions;
  readonly #entries = new Map<string, Entry>();
  readonly #hostKeys: HostKeys;
  readonly #deployments: Deployments;
  readonly #uci: UciPlans;
  readonly #uciHistory: UciHistory;
  readonly #traces = new Traces();
  readonly #history: History;
  readonly #sshKeys: SshKeys;
  readonly #keyLogin: KeyLogin;
  readonly #geoData: GeoData;
  /** GeoIP policies whose table a deployment changes: saved on the host once the change is kept. */
  readonly #geoPending = new Map<string, { hostId: string; config: GeoIpConfig }>();
  /** The panel's last refresh of each host's GeoIP table, and why a timer could not be set up. */
  readonly #geoAuto = new Map<string, NonNullable<GeoHostState['auto']>>();
  readonly #geoTimerErrors = new Map<string, string>();
  readonly #geoInterval: ReturnType<typeof setInterval>;

  private constructor(options: HostManagerOptions) {
    this.#options = options;
    this.#sshKeys = options.sshKeys ?? new SshKeys({ configFile: options.sshConfigFile, runtimeDir: options.controlDir, sshDir: options.sshDir });
    this.#keyLogin = new KeyLogin({ keys: this.#sshKeys, configFile: options.sshConfigFile });
    this.#geoData = options.geoData ?? new GeoData({ directory: join(options.configDir, 'geoip') });
    // Every hour: hosts that let the panel refresh their GeoIP table get each new release.
    this.#geoInterval = setInterval(() => {
      for (const entry of this.#entries.values()) void this.#autoRefreshGeo(entry);
    }, 60 * 60_000);
    this.#geoInterval.unref();
    this.#hostKeys = options.hostKeys ?? new HostKeys({ configFile: options.sshConfigFile });
    const entryOf = (hostId: string) => {
      const entry = this.#entries.get(hostId);
      if (entry === undefined) throw new Error(`host ${hostId} is gone`);
      return entry;
    };
    this.#deployments = new Deployments({
      ...(options.rollbackSeconds !== undefined && { seconds: options.rollbackSeconds }),
      log: (entry) => this.#logChange(entry),
      fileContext: async (target, family, name, shown) => (target.kind === 'sandbox' ? undefined : fileContext(this.#persistTarget(entryOf(target.hostId)), family, name, shown)),
      // Rules that name countries, from the source the host's GeoIP uses.
      countries: async (target) => {
        const { source } = await readGeoConfig(this.#geoTarget(entryOf(target.hostId)));
        return this.#geoData.dataset(source).catch((error: unknown) => {
          throw new HostError('geoip-fetch-failed', error instanceof Error ? error.message : String(error));
        });
      },
      // The sandbox is gone when hopdeck stops: there is no boot to save for.
      planPersist: async (target, inputs) => (target.kind === 'sandbox' ? undefined : planPersist(this.#persistTarget(entryOf(target.hostId)), inputs)),
      afterConfirm: async (view, deployTarget, persist) => {
        if (deployTarget.kind === 'sandbox') return undefined;
        const target = this.#persistTarget(entryOf(view.hostId));
        if (persist.basis === undefined) return { written: [], removed: [], skipped: [], notManaged: [], problem: view.persist?.problem ?? { code: 'persistence-unavailable', detail: 'saving was not planned' } };
        return persistChange(target, persist.inputs, persist.basis, persist.choices);
      },
      record: (view) => this.#history.record(this.#historyTarget(entryOf(view.hostId)), view),
    });
    this.#uci = new UciPlans({
      ...(options.rollbackSeconds !== undefined && { seconds: options.rollbackSeconds }),
      log: (entry) => this.#logChange(entry),
      // A history that cannot be written must not stop a change; recording the change says why.
      beforeChange: (target) => this.#uciHistory.beforeChange(this.#uciHistoryTarget(entryOf(target.hostId))).catch(() => undefined),
      record: (view) => this.#uciHistory.record(this.#uciHistoryTarget(entryOf(view.hostId)), view),
    });
    this.#uciHistory = new UciHistory({
      operator: options.operator ?? { user: userInfo().username, computer: hostname() },
      busy: (hostId) => this.#uci.busy(hostId),
    });
    this.#history = new History({
      operator: options.operator ?? { user: userInfo().username, computer: hostname() },
      busy: (hostId) => this.#deployments.busy(hostId) || this.#uci.busy(hostId),
    });
  }

  static async open(options: HostManagerOptions): Promise<HostManager> {
    const manager = new HostManager(options);
    // Before any ssh runs: it has to know which agent to ask for keys.
    await manager.#sshKeys.start();
    // nftables is Linux's: on Windows, the machine hopdeck runs on is no host for it.
    if (process.platform !== 'win32') {
      manager.#put({ id: 'local', kind: 'local', name: 'localhost', executor: new LocalExecutor(), status: { state: 'new' }, manualOverride: false });
    }
    if (options.sandbox !== undefined) {
      manager.#put({ id: 'sandbox', kind: 'sandbox', name: 'sandbox', executor: options.sandbox.executor, status: { state: 'new' }, manualOverride: false });
    }
    for (const host of await readInventory(options.configDir)) {
      manager.#put(manager.#sshEntry(host));
    }
    return manager;
  }

  list(): HostSummary[] {
    return [...this.#entries.values()].map(summary);
  }

  get(id: string): HostSummary | undefined {
    const entry = this.#entries.get(id);
    return entry && summary(entry);
  }

  async add(input: { destination: string; name?: string | undefined }): Promise<HostSummary> {
    const destination = input.destination.trim();
    if (!isValidDestination(destination)) throw new InvalidHostError(`invalid SSH destination: ${destination}`);
    const name = input.name?.trim() || destination;
    if (name.length > 100) throw new InvalidHostError('name is too long');
    const exists = [...this.#entries.values()].some((entry) => entry.destination === destination);
    if (exists) throw new InvalidHostError(`host already added: ${destination}`);

    const entry = this.#sshEntry({ id: randomUUID(), destination, name });
    this.#put(entry);
    await this.#save();
    return summary(entry);
  }

  /** Returns false for unknown ids; built-in hosts cannot be removed. */
  async remove(id: string): Promise<boolean> {
    const entry = this.#entries.get(id);
    if (entry?.kind !== 'ssh') return false;
    this.#entries.delete(id);
    closeExecutor(entry.executor);
    await this.#save();
    return true;
  }

  /** Collects facts and detects privileges; failures become an error status. */
  async connect(id: string): Promise<HostSummary | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    this.#history.reset(id);
    this.#uciHistory.reset(id);
    // Connecting is the user asking to log in again.
    if (entry.executor instanceof LoginGuard) entry.executor.reset();
    try {
      const facts = await collectFacts(entry.executor);
      const privilege = await detectPrivilege(entry.executor, facts);
      if (privilege.kind !== 'sudo-password') delete entry.password;
      entry.status = { state: 'connected', facts, privilege, passwordStored: entry.password !== undefined };
    } catch (error) {
      entry.status = { state: 'error', error: toStatusError(error) };
    }
    return summary(entry);
  }

  /** Checks the password by running `nft --version` through sudo, then keeps it in memory. */
  async setSudoPassword(id: string, password: string): Promise<HostSummary | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const { status } = entry;
    if (status.state !== 'connected' || status.privilege.kind !== 'sudo-password' || status.facts.nft === undefined) {
      throw new HostStateError(`${entry.name} does not need a sudo password in its current state; reconnect to refresh it`);
    }
    const access = { executor: entry.executor, nftPath: status.facts.nft.path, privilege: status.privilege, password };
    let result;
    try {
      result = await runNft(access, ['--version']);
    } catch (error) {
      // The password was right, but sudo will not run nft for this user: that is
      // the host's real state, so the status says so instead of an error popup.
      if (error instanceof HostError && error.code === 'sudo-not-allowed') {
        entry.status = { ...status, privilege: { kind: 'none', reason: 'sudo-not-allowed', detail: error.detail } };
        return summary(entry);
      }
      throw error;
    }
    if (result.exitCode !== 0) {
      throw new HostError('command-failed', result.stderr.trim() || `nft exited with code ${result.exitCode}`);
    }
    entry.password = password;
    entry.status = { ...status, passwordStored: true };
    return summary(entry);
  }

  /** Switches Manual override for this session: tables may then be changed without adopting them. */
  setManualOverride(id: string, enabled: boolean): HostSummary | undefined {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    entry.manualOverride = enabled;
    return summary(entry);
  }

  /**
   * Checks changes and stages them on the host; nothing changes until apply.
   * Whatever changed the managed tables since the last version goes into the
   * history first, so the change is recorded against what it really changed.
   */
  async prepareDeployment(id: string, changes: readonly TableChange[], options: PrepareOptions = {}): Promise<DeploymentView | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const target = this.#target(entry);
    if (target.platform.firewall === 'nft') await this.#observe(entry, await this.#readJson(entry));
    return this.#deployments.prepare(target, changes, options);
  }

  async deployment(id: string, action: 'get' | 'apply' | 'confirm' | 'rollback' | 'discard', choices: PersistChoices = {}): Promise<DeploymentView | undefined> {
    const hostId = this.#deployments.hostOf(id);
    const entry = hostId === undefined ? undefined : this.#entries.get(hostId);
    if (entry === undefined) return undefined;
    const target = this.#target(entry);
    switch (action) {
      case 'get':
        return this.#deployments.refresh(id, target);
      case 'apply':
        return this.#deployments.apply(id, target);
      case 'confirm': {
        const view = await this.#deployments.confirm(id, target, choices);
        if (view.state === 'confirmed') await this.#keepGeo(entry, view);
        return view;
      }
      case 'rollback':
        this.#geoPending.delete(id);
        return this.#deployments.rollback(id, target);
      case 'discard': {
        const view = this.#deployments.get(id);
        this.#geoPending.delete(id);
        await this.#deployments.discard(id, target);
        return view;
      }
    }
  }

  /** A UCI configuration of an OpenWrt host as committed, without changes waiting anywhere, and the hash of its file. */
  async uciConfig(id: string, config: string): Promise<{ config: UciConfig; hash: string } | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const target = this.#target(entry);
    if (target.platform.id !== 'openwrt') throw new HostError('platform-read-only', 'UCI is OpenWrt’s configuration; this host is not OpenWrt');
    // The hash first: a change in between makes it older than what is read, so a plan made on it is refused rather than misplaced.
    const hash = await configHash(target, config);
    const read = await readConfig(target, config, undefined);
    // A change made in LuCI since the history's newest version is noticed here.
    if (config === 'firewall') await this.#uciHistory.observe(this.#uciHistoryTarget(entry), hash).catch(() => undefined);
    return { config: read, hash };
  }

  /** The history of an OpenWrt host's firewall configuration, and one version of it. */
  async uciHistory(id: string): Promise<UciHistoryState | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#uciHistory.state(this.#uciHistoryTarget(entry));
  }

  async uciHistoryVersion(id: string, version: number): Promise<UciHistoryDetail | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#uciHistory.version(this.#uciHistoryTarget(entry), version);
  }

  /** Stages changes of a UCI configuration in hopdeck's own rpcd session; nothing changes until apply. */
  async prepareUci(
    id: string,
    config: string,
    changes: readonly UciChange[],
    options: { base?: string; files?: readonly IncludeFile[]; restoredFrom?: number } = {},
  ): Promise<UciPlanView | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    return this.#uci.prepare(this.#target(entry), config, changes, options);
  }

  /** The content of a file fw4 includes on an OpenWrt host, and the files it includes without a UCI section. */
  async uciInclude(id: string, path: string): Promise<string | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    return readInclude(this.#target(entry), path);
  }

  /** The hosts an OpenWrt router knows on its networks, by DHCP or by its configuration. */
  async dhcpHosts(id: string): Promise<DhcpHost[] | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    return dhcpHosts(this.#target(entry));
  }

  async uciAutomaticIncludes(id: string): Promise<string[] | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    return automaticIncludes(this.#target(entry));
  }

  async uciPlan(id: string, action: 'get' | 'apply' | 'confirm' | 'rollback' | 'discard'): Promise<UciPlanView | undefined> {
    const hostId = this.#uci.hostOf(id);
    const entry = hostId === undefined ? undefined : this.#entries.get(hostId);
    if (entry === undefined) return undefined;
    const target = this.#target(entry);
    switch (action) {
      case 'get':
        return this.#uci.refresh(id, target);
      case 'apply':
        return this.#uci.apply(id, target);
      case 'confirm': {
        const view = await this.#uci.confirm(id, target);
        const geo = this.#geoPending.get(id);
        if (geo !== undefined && view.state === 'confirmed') {
          this.#geoPending.delete(id);
          await writeGeoConfig(this.#geoTarget(entry), geo.config);
        }
        return view;
      }
      case 'rollback':
        this.#geoPending.delete(id);
        return this.#uci.rollback(id, target);
      case 'discard': {
        const view = this.#uci.get(id);
        this.#geoPending.delete(id);
        await this.#uci.discard(id, target);
        return view;
      }
    }
  }

  /** Starts tracing packets that match the filter; the host removes the tracing table on its own at the end. */
  async startTrace(id: string, filter: TraceFilter, options: TraceOptions): Promise<TraceView | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    return this.#traces.start(this.#target(entry), filter, options);
  }

  async trace(id: string, action: 'get' | 'stop' | 'discard'): Promise<TraceView | undefined> {
    const hostId = this.#traces.hostOf(id);
    const entry = hostId === undefined ? undefined : this.#entries.get(hostId);
    if (entry === undefined) return undefined;
    const target = this.#target(entry);
    if (action === 'stop') return this.#traces.stop(id, target);
    const view = await this.#traces.get(id, target);
    if (action === 'discard') this.#traces.discard(id);
    return view;
  }

  /** Sends a ping, and with a port a TCP connection attempt, over loopback in the sandbox: traffic to trace. */
  async testTraffic(id: string, port: number | undefined): Promise<string | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    if (entry.kind !== 'sandbox') throw new HostStateError('test traffic is only sent inside the sandbox');
    const commands = ['ping -c 1 -W 1 127.0.0.1', ...(port === undefined ? [] : [`nc -z -w 1 127.0.0.1 ${port}`])];
    const script = commands.map((command) => `echo "$ ${command}"; ${command} 2>&1; echo "exit code $?"`).join('; ');
    const result = await entry.executor.exec(['sh', '-c', `PATH="$PATH:/usr/sbin:/sbin"; ${script}`]);
    return result.stdout.trim();
  }

  async persistence(id: string): Promise<PersistenceStatus | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : persistenceStatus(this.#persistTarget(entry));
  }

  /** What the panel has of each GeoIP source: release, age, ranges per country. */
  geoSources(): Promise<GeoSourceStatus[]> {
    return this.#geoData.status();
  }

  /** Fetches a GeoIP source again; the error, if any, stays in its status too. */
  async refreshGeo(source: GeoSource): Promise<GeoSourceStatus[]> {
    await this.#geoData.refresh(source);
    return this.#geoData.status();
  }

  /** A host's GeoIP policies, and whether their table is there now. */
  async geoState(id: string): Promise<GeoHostState | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const config = await readGeoConfig(this.#geoTarget(entry));
    // On OpenWrt, the policies are UCI sections of the firewall's, not a table.
    const uci = this.#platform(entry).firewall === 'uci';
    const listing = uci ? '' : await this.#readListing(entry);
    const present = uci
      ? (await readConfig(this.#target(entry), 'firewall', undefined)).sections.some((section) => section.name.startsWith(GEOIP_SECTION_PREFIX))
      : tableText(listing, 'inet', GEOIP_TABLE) !== undefined;
    const countrySets = countrySetsOfRuleset(listing).map(({ family, table, name, countries, networks, managed }): GeoHostCountrySet => {
      const release = releaseOf(config, { family, table, name });
      return { family, table, name, countries, networks, editable: managed || entry.manualOverride, ...(release !== undefined && { source: release.source, release: release.version }) };
    });
    const auto = this.#geoAuto.get(id);
    const timerError = this.#geoTimerErrors.get(id);
    let timer: GeoTimerStatus | undefined;
    if (config.refresh === 'host' && entry.kind !== 'sandbox' && this.#platform(entry).firewall === 'nft') timer = await geoTimerStatus(this.#geoTimerTarget(entry)).catch(() => undefined);
    return {
      config,
      tablePresent: present,
      ...(countrySets.length > 0 && { countrySets }),
      ...(auto !== undefined && { auto }),
      ...(timer !== undefined && { timer }),
      ...(timerError !== undefined && { timerError }),
    };
  }

  /** Starts the host's GeoIP update now, in the background; its status says when it is done. */
  async runGeoTimer(id: string): Promise<GeoHostState | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    if (this.#platform(entry).firewall === 'uci') throw new HostError('invalid-definition', 'OpenWrt has no GeoIP timer of hopdeck’s');
    await runGeoTimer(this.#geoTimerTarget(entry));
    return this.geoState(id);
  }

  /** Looks at a host's data now, as the panel does every hour in refresh mode panel. */
  async refreshGeoNow(id: string): Promise<GeoHostState | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    await this.#autoRefreshGeo(entry, true);
    return this.geoState(id);
  }

  /**
   * The panel's own refresh, for the hosts that want it (refresh mode
   * panel): when a source has a newer release than the host's table was
   * made from, the table is made again and applied as any change is, the
   * watchdog armed and a new SSH connection tried, and kept without asking.
   * Where something needs a person (a policy would cut hopdeck's own
   * connection, the file is not the live table, another change waits),
   * nothing is applied, and the tab says why.
   */
  async #autoRefreshGeo(entry: Entry, now = false): Promise<void> {
    if (entry.status.state !== 'connected') return;
    const record = (result: 'ok' | 'error' | 'skipped', detail: string, version?: string): void => {
      this.#geoAuto.set(entry.id, { at: new Date().toISOString(), result, detail, ...(version !== undefined && { version }) });
    };
    try {
      const config = await readGeoConfig(this.#geoTarget(entry));
      const enabled = config.policies.some((policy) => policy.enabled);
      const uci = this.#platform(entry).firewall === 'uci';
      const sets = uci ? [] : (config.sets ?? []);
      if (config.refresh !== 'panel' || (!enabled && sets.length === 0)) return;
      const dataset = await this.#geoData.fresh(config.source, now ? 0 : GEO_MAX_AGE_MS);
      const tableOld = enabled && !sameRelease(config.applied, dataset);
      if (!tableOld && sets.every((set) => sameRelease(set, dataset))) {
        if (now) record('ok', 'the table is made from the latest release', dataset.version);
        return;
      }
      if (this.#deployments.busy(entry.id) || this.#uci.busy(entry.id)) return record('skipped', 'another change is under way on the host; next time', dataset.version);
      const client = entry.kind === 'ssh' ? await sshClient(entry.executor) : undefined;
      if (client !== undefined && blockingPolicies(config, dataset.countries, client.address, client.port).length > 0) {
        return record('error', `the new release would drop hopdeck's own connection from ${client.address}; review it in the tab`, dataset.version);
      }
      const next: GeoIpConfig = enabled ? { ...config, applied: releaseNow(dataset) } : config;
      if (uci) {
        const planned = await this.#planGeoUci(entry, next, dataset);
        if (planned === 'saved') return record('ok', `release ${dataset.version} has the same networks`, dataset.version);
        if (planned.state !== 'planned') {
          await this.uciPlan(planned.id, 'discard').catch(() => undefined);
          return record('error', `not applied: ${planned.validation.message}`, dataset.version);
        }
        const applied = await this.uciPlan(planned.id, 'apply');
        if (applied?.state !== 'awaiting-confirmation') {
          this.#geoPending.delete(planned.id);
          return record('error', `applying failed: ${applied?.outcome?.detail ?? applied?.state ?? 'unknown'}`, dataset.version);
        }
        const kept = await this.uciPlan(planned.id, 'confirm');
        if (kept?.state !== 'confirmed') return record('error', `not kept: ${kept?.outcome?.detail ?? kept?.state ?? 'unknown'}`, dataset.version);
        return record('ok', `applied release ${dataset.version}`, dataset.version);
      }
      const definition = tableOld ? geoTable(config, dataset.countries) : undefined;
      const changes: TableChange[] = [
        ...(definition === undefined ? [] : [{ kind: 'replace' as const, family: 'inet' as const, table: GEOIP_TABLE, definition }]),
        ...(await this.#countryRefresh(entry, config, dataset)),
      ];
      if (changes.length === 0) return record('skipped', 'the sets of countries are in tables hopdeck does not manage; adopt them, or switch on Manual override', dataset.version);
      const planned = await this.prepareDeployment(entry.id, changes, { refreshCountries: true, unrecorded: true });
      if (planned === undefined) return;
      if (planned.state === 'planned' && nothingChanges(planned)) {
        await this.deployment(planned.id, 'discard');
        await writeGeoConfig(this.#geoTarget(entry), withReleases(next, planned));
        return record('ok', `release ${dataset.version} has the same networks`, dataset.version);
      }
      const persist = planned.persist;
      const saving = persist?.tables.find((table) => table.choice !== undefined || table.problem !== undefined);
      const blocked =
        planned.state !== 'planned'
          ? planned.validation.message
          : persist?.problem !== undefined
            ? persist.problem.detail
            : (saving?.choice?.detail ?? saving?.problem?.detail);
      if (blocked !== undefined) {
        if (planned.state === 'planned') await this.deployment(planned.id, 'discard');
        return record('error', `not applied, as it needs a person: ${blocked}`, dataset.version);
      }
      this.#geoPending.set(planned.id, { hostId: entry.id, config: next });
      const applied = await this.deployment(planned.id, 'apply');
      if (applied?.state !== 'awaiting-confirmation') {
        this.#geoPending.delete(planned.id);
        return record('error', `applying failed: ${applied?.outcome?.detail ?? applied?.state ?? 'unknown'}`, dataset.version);
      }
      const kept = await this.deployment(planned.id, 'confirm');
      if (kept?.state !== 'confirmed') return record('error', `not kept: ${kept?.outcome?.detail ?? kept?.state ?? 'unknown'}`, dataset.version);
      record('ok', `applied release ${dataset.version}`, dataset.version);
    } catch (error) {
      record('error', error instanceof HostError ? error.detail || error.code : error instanceof Error ? error.message : String(error));
    }
  }

  /** The timer on the host follows the policies: there in refresh mode host with a table to refresh, else not. */
  async #syncGeoTimer(entry: Entry, config: GeoIpConfig): Promise<void> {
    if (entry.kind === 'sandbox') return;
    const target = this.#geoTimerTarget(entry);
    try {
      const enabled = config.policies.some((policy) => policy.enabled);
      const sets = config.refresh === 'host' ? await countrySetsLocation(this.#persistTarget(entry)) : undefined;
      if (config.refresh !== 'host' || (!enabled && sets === undefined)) {
        if ((await geoTimerStatus(target)).installed) await removeGeoTimer(target);
        if (config.refresh === 'host' && (config.sets ?? []).length > 0) {
          throw new HostError('persistence-unavailable', 'no file loaded at boot has the sets of countries that rules name, so the timer would have nowhere to write them; save the tables under "After a reboot" first');
        }
      } else {
        const table = enabled ? await tableLocation(this.#persistTarget(entry), 'inet', GEOIP_TABLE) : undefined;
        if (enabled && table === undefined) throw new HostError('persistence-unavailable', 'no file loaded at boot defines the GeoIP table, so the timer would have nowhere to write it');
        const place: GeoUpdatePlace = {
          main: (table?.main ?? sets?.main)!,
          ...(table !== undefined && { file: table.file }),
          ...(sets !== undefined && { countrySets: { file: sets.file, sets: sets.sets } }),
        };
        await installGeoTimer(target, config, place);
      }
      this.#geoTimerErrors.delete(entry.id);
    } catch (error) {
      this.#geoTimerErrors.set(entry.id, error instanceof HostError ? error.detail || error.code : String(error));
    }
  }

  #geoTimerTarget(entry: Entry): GeoHostTarget & { systemd: boolean } {
    const status = entry.status as Extract<HostStatus, { state: 'connected' }>;
    return { ...this.#geoTarget(entry), systemd: status.facts.systemd };
  }

  /**
   * Plans the table a host's GeoIP policies make, as any change is planned;
   * the policies are saved on the host once it is kept. With no table to
   * make or remove, the policies are saved at once. Says which policies
   * would cut hopdeck's own SSH connection.
   */
  async planGeo(id: string, config: GeoIpConfig): Promise<GeoPlan | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const dataset = await this.#geoData.dataset(config.source);
    const problems = geoProblems(config, new Set(Object.keys(dataset.countries)));
    if (problems.length > 0) throw new HostError('invalid-definition', `GeoIP policies with problems: ${JSON.stringify(problems)}`);
    const client = entry.kind === 'ssh' ? await sshClient(entry.executor) : undefined;
    const cut = client === undefined ? [] : blockingPolicies(config, dataset.countries, client.address, client.port);
    const lockout = client === undefined || cut.length === 0 ? undefined : { ...client, policies: cut.map((policy) => policy.name || policy.id) };
    if (this.#platform(entry).firewall === 'uci') {
      const enabled = config.policies.some((policy) => policy.enabled);
      const { applied: _, ...unapplied } = config;
      const next: GeoIpConfig = enabled ? { ...unapplied, applied: { source: config.source, version: dataset.version, at: new Date().toISOString() } } : unapplied;
      const planned = await this.#planGeoUci(entry, next, dataset);
      if (planned === 'saved') return { saved: true, ...(lockout !== undefined && { lockout }) };
      return { uciPlan: planned, ...(lockout !== undefined && { lockout }) };
    }
    const definition = geoTable(config, dataset.countries);
    const present = tableText(await this.#readListing(entry), 'inet', GEOIP_TABLE) !== undefined;
    const saved = await readGeoConfig(this.#geoTarget(entry));
    // With the same policies and release, the table stays as it is: only how it is refreshed changed, if anything.
    const policiesSame = present && sameGeoTable(config, saved);
    const tableSame = policiesSame && sameRelease(saved.applied, dataset);
    const changes: TableChange[] = [];
    if (!tableSame && definition !== undefined) changes.push({ kind: 'replace', family: 'inet', table: GEOIP_TABLE, definition });
    else if (present && definition === undefined) changes.push({ kind: 'delete', family: 'inet', table: GEOIP_TABLE });
    changes.push(...(await this.#countryRefresh(entry, { ...config, ...(saved.sets !== undefined && { sets: saved.sets }) }, dataset)));
    const applied = definition === undefined ? undefined : tableSame ? saved.applied : releaseNow(dataset);
    const { applied: _applied, sets: _sets, ...asked } = config;
    const next: GeoIpConfig = { ...asked, ...(applied !== undefined && { applied }), ...(saved.sets !== undefined && { sets: saved.sets }) };
    const save = async (kept: GeoIpConfig): Promise<GeoPlan> => {
      await writeGeoConfig(this.#geoTarget(entry), kept);
      await this.#syncGeoTimer(entry, kept);
      return { saved: true, ...(lockout !== undefined && !tableSame && { lockout }) };
    };
    if (changes.length === 0) return save(next);
    const deployment = await this.prepareDeployment(id, changes, { refreshCountries: true, unrecorded: policiesSame || (!present && definition === undefined) });
    if (deployment === undefined) return undefined;
    if (deployment.state === 'planned' && nothingChanges(deployment)) {
      await this.deployment(deployment.id, 'discard');
      return save(withReleases(next, deployment));
    }
    if (deployment.state === 'planned') this.#geoPending.set(deployment.id, { hostId: id, config: next });
    return { deployment, ...(lockout !== undefined && { lockout }) };
  }

  /**
   * The changes that fill the sets of countries rules name from the data,
   * for each table with a set made from another release or source; only in
   * tables hopdeck may change. The rest of those tables stays as it is.
   */
  async #countryRefresh(entry: Entry, config: GeoIpConfig, dataset: GeoDataset): Promise<TableChange[]> {
    const listing = await this.#readListing(entry);
    const old = countrySetsOfRuleset(listing).filter((set) => (set.managed || entry.manualOverride) && !sameRelease(releaseOf(config, set), dataset));
    const tables = new Map(old.map(({ family, table }) => [`${family} ${table}`, { family, table }]));
    return [...tables.values()].map(({ family, table }) => ({ kind: 'replace', family, table, definition: tableText(listing, family, table)! }));
  }

  /** Once a change is kept: the GeoIP policies it was made of, the releases its sets of countries were made from, and the host's timer, which follows both. */
  async #keepGeo(entry: Entry, view: DeploymentView): Promise<void> {
    const pending = this.#geoPending.get(view.id);
    this.#geoPending.delete(view.id);
    const sets = view.tables.some((table) => [table.before, table.after].some((text) => text?.includes(COUNTRY_SET_COMMENT) === true));
    if (pending === undefined && !sets) return;
    const config = withReleases(pending?.config ?? (await readGeoConfig(this.#geoTarget(entry))), view);
    await writeGeoConfig(this.#geoTarget(entry), config);
    if (pending !== undefined || config.refresh === 'host') await this.#syncGeoTimer(entry, config);
  }

  /** `nft list ruleset`, without handles. */
  async #readListing(entry: Entry): Promise<string> {
    const listing = await runNft(this.#access(entry), ['list', 'ruleset']);
    if (listing.exitCode !== 0) throw new HostError('command-failed', listing.stderr.trim() || `nft exited with code ${listing.exitCode}`);
    return listing.stdout;
  }

  /**
   * GeoIP on OpenWrt: the UCI changes the policies make, staged as any change
   * of the firewall's, the sets' files with them; the policies are saved once
   * it is kept. When the configuration has them already, they are saved at once.
   */
  async #planGeoUci(entry: Entry, config: GeoIpConfig, dataset: GeoDataset): Promise<UciPlanView | 'saved'> {
    if (config.refresh === 'host') throw new HostError('invalid-definition', 'OpenWrt has no GeoIP timer of hopdeck’s; let the panel refresh it, or refresh it by hand');
    const target = this.#target(entry);
    const { config: firewall, hash } = (await this.uciConfig(entry.id, 'firewall'))!;
    const files = new Map<string, string>();
    for (const section of firewall.sections) {
      const path = section.type === 'ipset' && section.name.startsWith(GEOIP_SECTION_PREFIX) ? geoSetFileOf(section.options['name']) : undefined;
      if (path === undefined) continue;
      const read = await runAsRoot(target.access, ['cat', path]);
      if (read.exitCode === 0) files.set(path, read.stdout);
    }
    const { changes, files: written } = geoUciChanges(firewall, config, dataset.countries, files);
    if (changes.length === 0) {
      await writeGeoConfig(this.#geoTarget(entry), config);
      return 'saved';
    }
    const plan = await this.#uci.prepare(target, 'firewall', changes, { base: hash, files: written });
    if (plan.state === 'planned') this.#geoPending.set(plan.id, { hostId: entry.id, config });
    return plan;
  }

  #geoTarget(entry: Entry): GeoHostTarget {
    return { executor: entry.executor, access: this.#access(entry), platform: this.#platform(entry) };
  }

  /** A table as the file that defines it writes it, for the editor (`source` absent where no file does); undefined for an unknown host. */
  async tableSource(id: string, family: Family, name: string): Promise<{ source?: TableFileSource } | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    if (entry.kind === 'sandbox' || entry.status.state !== 'connected') return {};
    const source = await tableSource(this.#persistTarget(entry), family, name);
    return source === undefined ? {} : { source };
  }

  /** save: write one table into the files as it is live; service: enable nftables.service. */
  async persist(id: string, action: 'save' | 'service', table?: { family: Family; name: string }): Promise<{ status: PersistenceStatus; result?: PersistResult } | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const target = this.#persistTarget(entry);
    let result: PersistResult | undefined;
    if (action === 'save' && table !== undefined) result = await saveTable(target, table.family, table.name);
    else await enableService(target);
    return { status: await persistenceStatus(target), ...(result && { result }) };
  }

  /** The history of the managed tables on a host, newest first. */
  async history(id: string): Promise<HistoryState | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#history.state(this.#historyTarget(entry));
  }

  /** One version with its tables; undefined for an unknown host or version. */
  async historyVersion(id: string, version: number): Promise<HistoryVersionDetail | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#history.version(this.#historyTarget(entry), version);
  }

  /** Saves settings on the host itself, where every admin shares them. */
  async saveSettings(id: string, settings: HostSettings): Promise<HistoryState | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#history.saveSettings(this.#historyTarget(entry), settings);
  }

  /** Where hopdeck keeps its files on the host, and what it may change there. */
  #platform(entry: Entry): Platform {
    const status = entry.status as Extract<HostStatus, { state: 'connected' }>;
    if (entry.kind !== 'sandbox' || this.#options.sandbox === undefined) return platform(status.facts.platform);
    const { directory } = this.#options.sandbox;
    return { ...platform('linux'), configDir: `${directory}/etc/hopdeck`, stateDir: `${directory}/var/lib/hopdeck` };
  }

  #historyTarget(entry: Entry): HistoryTarget {
    const access = this.#access(entry);
    const status = entry.status as Extract<HostStatus, { state: 'connected' }>;
    return { hostId: entry.id, kind: entry.kind, executor: entry.executor, access, platform: this.#platform(entry), login: status.facts.user };
  }

  #persistTarget(entry: Entry): PersistTarget {
    const access = this.#access(entry);
    const status = entry.status as Extract<HostStatus, { state: 'connected' }>;
    return { kind: entry.kind, executor: entry.executor, access, facts: status.facts };
  }

  #uciHistoryTarget(entry: Entry): UciHistoryTarget {
    const status = entry.status as Extract<HostStatus, { state: 'connected' }>;
    return { ...this.#target(entry), login: status.facts.user };
  }

  #target(entry: Entry): DeployTarget {
    const access = this.#access(entry);
    const status = entry.status as Extract<HostStatus, { state: 'connected' }>;
    return {
      hostId: entry.id,
      name: entry.name,
      kind: entry.kind,
      executor: entry.executor,
      access,
      platform: this.#platform(entry),
      systemd: status.facts.systemd,
      manualOverride: entry.manualOverride,
      freshExecutor: entry.kind === 'ssh' ? this.#freshExecutor(entry) : undefined,
    };
  }

  #freshExecutor(entry: Entry): Executor {
    const { destination, identityFile } = this.#sshTarget(entry);
    return (
      this.#options.createSshExecutor?.(destination, { shared: false, identityFile }) ??
      new SshExecutor({
        destination,
        identityFile,
        controlDir: this.#options.controlDir,
        configFile: this.#options.sshConfigFile,
        env: this.#sshKeys.env,
        shareConnection: false,
      })
    );
  }

  /** One JSON line per event in changes.log next to hosts.json, and a line in the host's system log. */
  async #logChange(entry: DeployLogEntry): Promise<void> {
    const host = this.#entries.get(entry.host);
    const line = { time: new Date().toISOString(), ...entry, destination: host?.destination ?? host?.name };
    await mkdir(this.#options.configDir, { recursive: true, mode: 0o700 });
    await appendFile(join(this.#options.configDir, 'changes.log'), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    // The sandbox shares this machine's system log, which is not its own.
    if (host === undefined || host.kind === 'sandbox') return;
    const override = entry.manualOverride ? ' with Manual override' : '';
    const detail = entry.detail === undefined ? '' : `: ${entry.detail}`;
    await journal(host.executor, `deployment ${entry.deployment} ${entry.event}${override}: ${entry.tables.join(', ')}${detail}`);
  }

  /** The private keys ssh would offer an SSH host, and which of them need a passphrase. */
  async sshKeys(id: string): Promise<SshKeysView | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#sshKeys.list(this.#sshTarget(entry));
  }

  /** Puts a key into the agent with its passphrase, for `seconds` or as long as the agent runs; the passphrase is kept nowhere. */
  async unlockSshKey(id: string, file: string, passphrase: string, seconds: number | undefined): Promise<SshKeysView | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#sshKeys.unlock(this.#sshTarget(entry), file, passphrase, seconds);
  }

  /**
   * Puts a key into the account's authorized_keys with one password login and
   * checks that it gets in alone; with `allow`, first adds to sshd's
   * configuration what lets keys in. The password is kept nowhere.
   */
  async setUpKeyLogin(id: string, file: string, password: string, allow: boolean): Promise<KeySetupResult | undefined> {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#keyLogin.setUp(this.#sshTarget(entry), file, password, { allow });
  }

  /**
   * Generates a key for an SSH host and makes ssh offer it there: hopdeck adds
   * it itself (hosts.json, ssh -i), or a Host block in ~/.ssh/config names it.
   * With a passphrase, the key goes to the agent at once, for `seconds`.
   */
  async generateKey(id: string, spec: KeySpec, use: KeyUse, seconds: number | undefined): Promise<{ key: GeneratedKey; keys: SshKeysView } | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const destination = this.#destination(entry);
    const comment = spec.comment.trim() || `${userInfo().username}@${hostname()}`;
    const made = await this.#sshKeys.generate({ ...spec, comment });
    const used = await this.#offerKey(entry, destination, made.file, use);
    if (spec.passphrase !== '') await this.#sshKeys.unlock(this.#sshTarget(entry), made.file, spec.passphrase, seconds);
    return { key: { ...made, ...used }, keys: await this.#sshKeys.list(this.#sshTarget(entry)) };
  }

  /** The private keys in ~/.ssh (or HOPDECK_SSH_DIR), which a host can be given instead of a new one. */
  async availableKeys(): Promise<{ dir: string; keys: AvailableKey[] }> {
    return { dir: this.#sshKeys.sshDir, keys: await this.#sshKeys.available() };
  }

  /** Makes ssh offer an SSH host one of the keys availableKeys() lists, as generateKey() does a new one. */
  async useKey(id: string, file: string, use: KeyUse): Promise<{ used: UsedKey; keys: SshKeysView } | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const destination = this.#destination(entry);
    if (!(await this.#sshKeys.available()).some((key) => key.file === file)) {
      throw new HostError('command-failed', `${file} is not a private key in ${this.#sshKeys.sshDir}`);
    }
    const used = await this.#offerKey(entry, destination, file, use);
    return { used, keys: await this.#sshKeys.list(this.#sshTarget(entry)) };
  }

  /** Makes ssh offer the host the key: hopdeck adds it itself (hosts.json, ssh -i), or a Host block in ~/.ssh/config names it. */
  async #offerKey(entry: Entry, destination: string, file: string, use: KeyUse): Promise<UsedKey> {
    if (use === 'hopdeck') {
      await this.#rememberKey(entry, file);
      return { file, use };
    }
    const config = await addIdentityToConfig({ configFile: this.#options.sshConfigFile ?? join(homedir(), '.ssh', 'config'), destination, identityFile: file });
    return { file, use, config };
  }

  /** Stops adding the key hopdeck remembers for an SSH host; ~/.ssh/config decides alone again. */
  async forgetKey(id: string): Promise<SshKeysView | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    this.#destination(entry);
    await this.#rememberKey(entry, undefined);
    return this.#sshKeys.list(this.#sshTarget(entry));
  }

  /** Changes the key hopdeck adds for a host: a new executor with it, kept in hosts.json. */
  async #rememberKey(entry: Entry, file: string | undefined): Promise<void> {
    closeExecutor(entry.executor);
    entry.identityFile = file;
    entry.executor = this.#sshExecutor(entry.destination!, file);
    await this.#save();
  }

  /** Ends what hopdeck started for its hosts: its own ssh-agent, if any. */
  async close(): Promise<void> {
    clearInterval(this.#geoInterval);
    for (const entry of this.#entries.values()) closeExecutor(entry.executor);
    await this.#sshKeys.close();
  }

  /** Reads the key an SSH host presents and what known_hosts says about it. */
  async checkHostKey(id: string): Promise<HostKeyCheck | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    return this.#hostKeys.check(this.#destination(entry));
  }

  /** Records the host key the user confirmed by its fingerprint, then connects again. */
  async trustHostKey(id: string, fingerprint: string, replace: boolean): Promise<HostSummary | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    await this.#hostKeys.trust(this.#destination(entry), fingerprint, replace);
    return this.connect(id);
  }

  /** How ssh reaches an SSH host: its destination, and the key hopdeck adds for it. */
  #sshTarget(entry: Entry): SshTarget {
    return { destination: this.#destination(entry), identityFile: entry.identityFile };
  }

  #destination(entry: Entry): string {
    if (entry.kind !== 'ssh' || entry.destination === undefined) {
      throw new HostStateError(`${entry.name} is not an SSH host, so it has no host key`);
    }
    return entry.destination;
  }

  /**
   * Reads the live ruleset twice, as JSON and as text with handles. The two
   * reads are separate, so a tool changing the ruleset in between can leave a
   * rule without its text; the UI says so instead of guessing.
   */
  async readRuleset(id: string): Promise<RulesetSnapshot | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const access = this.#access(entry);

    const json = await runNft(access, ['-j', 'list', 'ruleset']);
    if (json.exitCode !== 0) throw new HostError('command-failed', json.stderr.trim() || `nft exited with code ${json.exitCode}`);
    const listing = await runNft(access, ['-a', 'list', 'ruleset']);
    if (listing.exitCode !== 0) {
      throw new HostError('command-failed', listing.stderr.trim() || `nft exited with code ${listing.exitCode}`);
    }

    const parsed = parseJson(json.stdout);
    await this.#observe(entry, parsed);
    return { json: parsed, listing: listing.stdout, readAt: new Date().toISOString() };
  }

  /** Counter values and table fingerprints: one `nft -j list ruleset`, reduced to what the panel polls for. */
  async live(id: string): Promise<LiveState | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const parsed = await this.#readJson(entry);
    await this.#observe(entry, parsed);
    return liveState(parsed, new Date().toISOString());
  }

  /**
   * `nft -j -t list ruleset`, parsed: without the elements of sets, which
   * counters and fingerprints do without, and which GeoIP's sets would make
   * megabytes of every look.
   */
  async #readJson(entry: Entry): Promise<unknown> {
    const json = await runNft(this.#access(entry), ['-j', '-t', 'list', 'ruleset']);
    if (json.exitCode !== 0) throw new HostError('command-failed', json.stderr.trim() || `nft exited with code ${json.exitCode}`);
    return parseJson(json.stdout);
  }

  /** Every look at the ruleset may find a change made outside hopdeck; see History.observe(). */
  async #observe(entry: Entry, json: unknown): Promise<void> {
    if (this.#platform(entry).firewall === 'nft') await this.#history.observe(this.#historyTarget(entry), json);
  }

  /** The host's interfaces with their addresses, and whether it forwards packets. */
  async network(id: string): Promise<HostNetwork | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    this.#access(entry);
    return readNetwork(entry.executor);
  }

  /** Where the host sends packets for an address: which interface, through which gateway. */
  async route(id: string, to: string): Promise<(HostRoute & { problem?: string }) | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    this.#access(entry);
    return readRoute(entry.executor, to);
  }

  /**
   * Turns on forwarding for IPv4 or IPv6, as port forwards need: now, and with
   * `persist` at boot too. The sandbox forwards in its own namespace only, and
   * keeps nothing for a boot it never has.
   */
  async enableForwarding(id: string, version: 'ip' | 'ip6', persist: boolean): Promise<HostNetwork | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    const access = this.#access(entry);
    const readOnly = firewallReadOnly(this.#platform(entry));
    if (readOnly !== undefined) throw new HostError('platform-read-only', readOnly);
    if (entry.kind === 'sandbox' && persist) throw new HostStateError('the sandbox has no boot to keep forwarding for; it is on until hopdeck stops');
    return enableForwarding({ executor: entry.executor, access }, version, persist);
  }

  /**
   * The packets log statements wrote to the host's kernel log, newest first;
   * with `after`, those since that journal cursor. The sandbox has none: the
   * kernel writes no packets from a network namespace of its own.
   */
  async packetLog(id: string, after: string | undefined): Promise<PacketLogView | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    // Its commands would read this machine's own kernel log, which is not the sandbox's.
    if (entry.kind === 'sandbox') throw new HostStateError('the sandbox has no packet log: the kernel writes none from a network namespace of its own');
    return readPacketLog(this.#access(entry), after);
  }

  /**
   * CPU and memory use, and uptime. CPU is measured since the previous reading; the first
   * one, or one after a long pause, reads twice a moment apart. No root needed.
   */
  async usage(id: string): Promise<HostUsage | undefined> {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    if (entry.status.state !== 'connected') throw new HostStateError(`${entry.name} is not connected; connect to it first`);
    const read = async () => {
      const result = await entry.executor.exec(['sh', '-c', USAGE_COMMAND]);
      if (result.exitCode !== 0) throw new HostError('command-failed', result.stderr.trim() || `reading /proc failed with code ${result.exitCode}`);
      try {
        return { ...parseUsage(result.stdout), at: Date.now() };
      } catch (error) {
        throw new HostError('command-failed', error instanceof Error ? error.message : String(error));
      }
    };
    let previous = entry.cpu;
    if (previous === undefined || Date.now() - previous.at > 60_000) {
      previous = { ...(await read()).cpu, at: Date.now() };
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const now = await read();
    entry.cpu = { ...now.cpu, at: now.at };
    return {
      readAt: new Date(now.at).toISOString(),
      cpu: { percent: Math.round(cpuPercent(previous, now.cpu)), threads: now.cpu.threads },
      memory: now.memory,
      uptime: now.uptime,
    };
  }

  /** How to run nft as root on a connected host; throws when that is not possible yet. */
  #access(entry: Entry): NftAccess {
    const { status } = entry;
    if (status.state !== 'connected') throw new HostStateError(`${entry.name} is not connected; connect to it first`);
    if (status.facts.nft === undefined) throw new HostError('nft-missing');
    return { executor: entry.executor, nftPath: status.facts.nft.path, privilege: status.privilege, password: entry.password };
  }

  #sshEntry(host: StoredHost): Entry {
    return {
      id: host.id,
      kind: 'ssh',
      name: host.name ?? host.destination,
      destination: host.destination,
      executor: this.#sshExecutor(host.destination, host.identityFile),
      status: { state: 'new' },
      manualOverride: false,
      identityFile: host.identityFile,
    };
  }

  /** The shared executor of an SSH host. */
  #sshExecutor(destination: string, identityFile: string | undefined): Executor {
    const connection = { destination, identityFile, configFile: this.#options.sshConfigFile, env: this.#sshKeys.env };
    return new LoginGuard(
      this.#options.createSshExecutor?.(destination, { shared: true, identityFile }) ??
        // Where ssh has no ControlMaster (Windows), one long session per host does its work.
        (sshSessionsWanted() ? new SessionExecutor(connection) : new SshExecutor({ ...connection, controlDir: this.#options.controlDir })),
    );
  }

  #put(entry: Entry): void {
    this.#entries.set(entry.id, entry);
  }

  async #save(): Promise<void> {
    const hosts: StoredHost[] = [...this.#entries.values()]
      .filter((entry) => entry.kind === 'ssh')
      .map((entry) => ({
        id: entry.id,
        destination: entry.destination!,
        name: entry.name,
        ...(entry.identityFile !== undefined && { identityFile: entry.identityFile }),
      }));
    await writeInventory(this.#options.configDir, hosts);
  }
}

function summary(entry: Entry): HostSummary {
  const { id, kind, name, destination, status, manualOverride } = entry;
  return destination === undefined
    ? { id, kind, name, status, manualOverride }
    : { id, kind, name, destination, status, manualOverride };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HostError('command-failed', `nft -j printed something that is not JSON (${reason}): ${text.slice(0, 300)}`);
  }
}

function toStatusError(error: unknown): { code: HostErrorCode | 'unknown'; detail: string } {
  if (error instanceof HostError) return { code: error.code, detail: error.detail };
  return { code: 'unknown', detail: error instanceof Error ? error.message : String(error) };
}

const INVENTORY_FILE = 'hosts.json';

async function readInventory(configDir: string): Promise<StoredHost[]> {
  let text: string;
  try {
    text = await readFile(join(configDir, INVENTORY_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const data = JSON.parse(text) as { hosts?: StoredHost[] };
  return (data.hosts ?? []).filter(
    (host) =>
      typeof host.id === 'string' &&
      typeof host.destination === 'string' &&
      isValidDestination(host.destination) &&
      (host.identityFile === undefined || typeof host.identityFile === 'string'),
  );
}

/** Writes a temporary file and renames it, so a crash never leaves a half-written inventory. */
async function writeInventory(configDir: string, hosts: StoredHost[]): Promise<void> {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const path = join(configDir, INVENTORY_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, hosts }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/** Ends what an executor keeps open, such as an SSH session. */
function closeExecutor(executor: Executor): void {
  (executor as Executor & { close?(): void }).close?.();
}
