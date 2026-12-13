// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import {
  fw4LogOrigin,
  openwrtFirewall,
  platform,
  tableKey,
  type Family,
  type HostFacts,
  type HostKind,
  type HostStatus,
  type HostSummary,
  type PlatformId,
  type Privilege,
  type TableChange,
  type TableFileSource,
  type UciChange,
} from '@hopdeck/core';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Callout } from '../components/Callout.tsx';
import { api } from '../api.ts';
import { ErrorBody, ErrorCallout, ErrorVarsProvider, errorTitle, toErrorInfo, type ErrorInfo } from '../components/ErrorCallout.tsx';
import { AlertIcon, CheckIcon, HostKindIcon, InfoIcon, LockIcon, RefreshIcon, SandboxIcon, TrashIcon } from '../components/icons.tsx';
import { PasswordField } from '../components/PasswordField.tsx';
import { Tabs } from '../components/Tabs.tsx';
import { useI18n } from '../i18n/I18nProvider.tsx';
import type { MessageKey } from '../i18n/locales.ts';
import { ListingView } from '../firewall/ruleset/ListingView.tsx';
import { changedTables } from '../firewall/ruleset/model.ts';
import { PacketPathView } from '../firewall/ruleset/PacketPathView.tsx';
import { NEW_TRACE_SESSION, TracePanel, type TraceSession } from '../firewall/trace/TracePanel.tsx';
import { PacketLogPanel, type PrefixOrigin } from '../firewall/log/PacketLogPanel.tsx';
import { GeoIpPanel } from '../geoip/GeoIpPanel.tsx';
import { ForwardsPanel } from '../firewall/forward/ForwardsPanel.tsx';
import { RulesetView } from '../firewall/ruleset/RulesetView.tsx';
import { useRuleset, type RulesetState } from '../firewall/ruleset/useRuleset.ts';
import { useLive } from '../firewall/ruleset/useLive.ts';
import { DeploymentDialog, type DeploymentResult } from '../firewall/deploy/DeploymentDialog.tsx';
import { NewTableDialog } from '../firewall/edit/NewTableDialog.tsx';
import { liveSource, newTableSource, type NewTableSpec } from '../firewall/edit/table-model.ts';
import { TableEditor, type EditorDraft, type EditorMode, type EditorProblem } from '../firewall/edit/TableEditor.tsx';
import { PersistencePanel } from '../firewall/deploy/PersistencePanel.tsx';
import { HistoryPanel } from '../firewall/history/HistoryPanel.tsx';
import { IncludesPanel } from '../openwrt/IncludesPanel.tsx';
import { UciHistoryPanel } from '../openwrt/UciHistoryPanel.tsx';
import { IpSetsPanel } from '../openwrt/IpSetsPanel.tsx';
import { NatPanel } from '../openwrt/NatPanel.tsx';
import { RedirectsPanel } from '../openwrt/RedirectsPanel.tsx';
import { TrafficRulesPanel } from '../openwrt/TrafficRulesPanel.tsx';
import { UciPlanDialog } from '../openwrt/UciPlanDialog.tsx';
import { UciTab } from '../openwrt/UciTab.tsx';
import { useUciFirewall } from '../openwrt/useUciFirewall.ts';
import { ZonesPanel } from '../openwrt/ZonesPanel.tsx';
import { HostSettings } from './HostSettings.tsx';
import { UsageMeter } from './UsageMeter.tsx';
import { useUsage } from './useUsage.ts';
import { HostKeyPanel } from './HostKeyPanel.tsx';
import { SshKeyPanel } from './SshKeyPanel.tsx';
import { ManualOverrideBanner, ManualOverrideButton } from './ManualOverride.tsx';
import styles from './HostView.module.css';
import { hostSubtitle } from './status.ts';

type Connected = Extract<HostStatus, { state: 'connected' }>;

/** Whether nft can run as root now, i.e. the ruleset can be read. */
function fullAccess(status: HostStatus): boolean {
  if (status.state !== 'connected' || status.facts.nft === undefined) return false;
  const { privilege } = status;
  return privilege.kind === 'root' || privilege.kind === 'sudo' || (privilege.kind === 'sudo-password' && status.passwordStored);
}

interface Editing {
  family: Family;
  table: string;
  mode: EditorMode;
  /** Set for a table that does not exist yet. */
  create?: NewTableSpec;
  draft?: EditorDraft;
  /** The definition sent for review last. */
  sent?: string;
  problem?: EditorProblem;
}

/** Lines nft names in its messages start with two of hopdeck's own; a restored managed marker adds one more. */
function rejection(result: DeploymentResult, sent: string): EditorProblem | undefined {
  const lines = (text: string) => text.trimEnd().split('\n').length;
  const after = result.view?.tables[0]?.after;
  // The variables of the table's file go before it, one a line.
  const defines = result.view?.tables[0]?.defines?.length ?? 0;
  const preamble = 2 + defines + (after === undefined ? 0 : Math.max(0, lines(after) - lines(sent)));
  if (result.view?.state === 'invalid') return { message: result.view.validation.message, preamble };
  if (result.error?.code === 'invalid-definition') return { message: result.error.message, preamble };
  return undefined;
}

const ACCESS_BADGES: Record<'root' | 'sudo' | 'sudo-password', { label: MessageKey; title: MessageKey }> = {
  root: { label: 'access.badge.root', title: 'access.root' },
  sudo: { label: 'access.badge.sudo', title: 'access.sudo' },
  'sudo-password': { label: 'access.badge.sudoPassword', title: 'access.sudoPasswordStored' },
};

interface HostViewProps {
  host: HostSummary;
  connecting: boolean;
  onConnect(): void;
  onRemove(): void;
  /** Rejects with an ApiError, e.g. code "wrong-password". */
  onUnlock(password: string): Promise<void>;
  /** A newer state of this host, e.g. after its key was trusted. */
  onUpdate(host: HostSummary): void;
}

export function HostView({ host, connecting, onConnect, onRemove, onUnlock, onUpdate }: HostViewProps) {
  const { t } = useI18n();
  const { status } = host;
  const subtitle = hostSubtitle(host);
  const readable = fullAccess(status);
  // OpenWrt's firewall is changed through UCI; its nftables only shown, as changing them would go behind fw4's back.
  const uci = status.state === 'connected' && platform(status.facts.platform).firewall === 'uci';
  const readOnly = uci;
  const ruleset = useRuleset(host.id, readable);
  const uciFirewall = useUciFirewall(host.id, readable && uci);
  // Changes of the UCI configuration being reviewed and applied.
  const [uciPlan, setUciPlan] = useState<{ changes: UciChange[]; files: { path: string; content: string }[]; restoredFrom?: number }>();
  // The router's configuration changed since the pending changes were made on it.
  const [uciStale, setUciStale] = useState(false);
  // Read every few seconds, it also notices when an SSH host stops letting hopdeck in.
  const usage = useUsage(host.id, status.state === 'connected');
  const loginLost = host.kind === 'ssh' && status.state === 'connected' && usage.error?.code === 'ssh-auth' ? usage.error : undefined;
  const errorVars = useMemo(() => ({ destination: host.destination ?? host.name }), [host.destination, host.name]);
  // Once the host lets hopdeck in again, what the refused login could not read is read again.
  const wasLost = useRef(false);
  useEffect(() => {
    if (loginLost !== undefined) {
      wasLost.current = true;
    } else if (wasLost.current) {
      wasLost.current = false;
      if (readable) ruleset.reload();
    }
    // Only the change of loginLost matters, not a new ruleset object.
  }, [loginLost]);
  const [tab, setTab] = useState('rules');
  // On OpenWrt the firewall starts at its zones, as LuCI's does.
  useEffect(() => {
    if (uci) setTab((current) => (current === 'rules' ? 'zones' : current));
  }, [uci]);
  // What made a line of the packet log on OpenWrt: a zone's policy, or a section that logs, as the router has them.
  const committed = uciFirewall.base;
  const logOrigin = useMemo(() => {
    if (committed === undefined) return undefined;
    const firewall = openwrtFirewall(committed);
    const policies = { in: 'uci.zones.input', out: 'uci.zones.output', forward: 'uci.zones.forward' } as const;
    const tabs = { rule: 'uci-rules', redirect: 'redirects', nat: 'nat' } as const;
    return (prefix: string): PrefixOrigin | undefined => {
      const origin = fw4LogOrigin(firewall, committed.sections, prefix);
      if (origin === undefined) return undefined;
      if (origin.kind === 'zone') {
        return { label: t('log.fw4.zone', { zone: origin.zone, policy: t(policies[origin.direction]) }), verdict: `policy ${origin.verdict}`, onShow: () => setTab('zones') };
      }
      return { label: t(`log.fw4.${origin.kind}`, { name: origin.name }), onShow: () => setTab(tabs[origin.kind]) };
    };
  }, [committed, t]);
  // A chain to scroll to once the rules tab is shown, e.g. picked in the packet path.
  const [scrollTarget, setScrollTarget] = useState<string>();
  // Changes being planned and applied in the deployment dialog.
  const [changes, setChanges] = useState<TableChange[]>();
  // The history version those changes put back, when they come from the history.
  const [restoredFrom, setRestoredFrom] = useState<number>();
  // The table open in the editor, which takes the place of the rules view.
  const [editing, setEditing] = useState<Editing>();
  // The table's file, read as the editor opens: its rules with their variables, if it is the live table.
  const [fileSource, setFileSource] = useState<{ key: string; source?: TableFileSource; error?: ErrorInfo }>();
  const editKey = editing === undefined || editing.create !== undefined ? undefined : `${editing.family} ${editing.table}`;
  useEffect(() => {
    if (editKey === undefined || editing === undefined) return;
    let cancelled = false;
    setFileSource(undefined);
    api
      .get<{ source?: TableFileSource }>(`/hosts/${encodeURIComponent(host.id)}/tables/${editing.family}/${encodeURIComponent(editing.table)}/source`)
      .then((read) => !cancelled && setFileSource({ key: editKey, ...(read.source !== undefined && { source: read.source }) }))
      .catch((error: unknown) => !cancelled && setFileSource({ key: editKey, error: toErrorInfo(error) }));
    return () => {
      cancelled = true;
    };
    // Read once each time a table is opened.
  }, [editKey, host.id]);
  const fileReady = editKey === undefined || fileSource?.key === editKey;
  const [creating, setCreating] = useState(false);
  const [traceSession, setTraceSession] = useState<TraceSession>(NEW_TRACE_SESSION);
  const [liveSeconds, setLiveSeconds] = useState(5);
  // Counters and changes are read while the rules (or the editor) or the packet log are in view.
  // Paused while the host refuses the login: it would only repeat that.
  const live = useLive(
    host.id,
    liveSeconds,
    readable && ['rules', 'logs', 'forwards', 'uci-rules', 'redirects', 'nat'].includes(tab) && ruleset.model !== undefined && loginLost === undefined,
  );
  // While hopdeck applies a change itself, the host differing is expected.
  const changed =
    live.info === undefined || ruleset.model === undefined || changes !== undefined || ruleset.loading
      ? []
      : changedTables(ruleset.model.fingerprints, live.info.state.fingerprints);
  const editedKey = editing === undefined ? undefined : tableKey(editing.family, editing.table);
  const changedOnHost =
    editedKey !== undefined && live.info !== undefined && ruleset.model !== undefined && changes === undefined
      ? live.info.state.fingerprints[editedKey] !== ruleset.model.fingerprints[editedKey]
      : false;
  const editedNode =
    editing === undefined || editing.create !== undefined
      ? undefined
      : ruleset.model?.ruleset.tables.find((node) => node.table.family === editing.family && node.table.name === editing.table);
  const source = useMemo(() => {
    if (editing?.create !== undefined) return newTableSource(editing.family, editing.table, editing.create);
    if (!fileReady) return undefined;
    return ruleset.model !== undefined && editedNode !== undefined ? liveSource(ruleset.model, editedNode, fileSource?.source) : undefined;
  }, [ruleset.model, editedNode, editing?.family, editing?.table, editing?.create, fileReady, fileSource]);

  useEffect(() => {
    if (tab !== 'rules' || scrollTarget === undefined) return;
    setScrollTarget(undefined);
    const element = document.getElementById(scrollTarget);
    if (element === null) return;
    element.closest('details')?.setAttribute('open', '');
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    if (!reduceMotion) {
      element.animate([{ backgroundColor: 'var(--accent-soft)' }, { backgroundColor: 'transparent' }], { duration: 1800 });
    }
  }, [tab, scrollTarget]);
  /** A tab of OpenWrt's firewall, with the changes pending for review above it. */
  const uciTab = (id: string, label: MessageKey, panel: () => ReactNode) => ({
    id,
    group: t('tabs.group.firewall'),
    label: t(label),
    content: (
      <UciTab
        state={uciFirewall}
        stale={uciStale}
        onReview={() => setUciPlan({ changes: uciFirewall.pending, files: uciFirewall.filesToSend() })}
        onStart={() => {
          setUciStale(false);
          uciFirewall.reload({ discard: true });
        }}
      >
        {panel}
      </UciTab>
    ),
  });
  const badge =
    readable && status.state === 'connected' && status.privilege.kind !== 'none' ? ACCESS_BADGES[status.privilege.kind] : undefined;

  return (
    <ErrorVarsProvider value={errorVars}>
      <section className={styles.view} aria-labelledby="host-title">
        <header className={styles.header}>
          <div className={styles.identity}>
            <span className={styles.icon}>
              <HostKindIcon kind={host.kind} />
            </span>
            <div className={styles.names}>
              <h1 id="host-title" className={styles.title}>
                {host.name}
              </h1>
              <p className={styles.subtitle}>
                <span className={'text' in subtitle ? 'mono' : undefined}>{'text' in subtitle ? subtitle.text : t(subtitle.key)}</span>
                {badge !== undefined && (
                  <span className={styles.accessBadge} title={t(badge.title)}>
                    <CheckIcon />
                    {t(badge.label)}
                  </span>
                )}
              </p>
            </div>
          </div>
          {status.state === 'connected' && <UsageMeter usage={usage.usage} error={loginLost === undefined ? usage.error : undefined} />}
          <div className={styles.actions}>
            <button type="button" className="btn" onClick={onConnect} disabled={connecting}>
              {connecting ? <span className="spinner" aria-hidden="true" /> : <RefreshIcon />}
              {t(status.state === 'new' ? 'host.connect' : 'host.reconnect')}
            </button>
            {readable && !readOnly && <ManualOverrideButton host={host} onUpdate={onUpdate} />}
            {host.kind === 'ssh' && (
              <button type="button" className="btn btn-ghost btn-danger" onClick={onRemove}>
                <TrashIcon />
                {t('host.remove')}
              </button>
            )}
          </div>
        </header>

        <ManualOverrideBanner host={host} onUpdate={onUpdate} />

        {host.kind === 'sandbox' && (
          <Callout tone="info" icon={<SandboxIcon />} title={t('host.sandboxTitle')}>
            {t('host.sandboxNote')}
          </Callout>
        )}

        {status.state === 'new' && (
          <p className={styles.loading} role="status">
            <span className="spinner" aria-hidden="true" />
            {t('status.connecting')}
          </p>
        )}

        {status.state === 'error' && (
          <ErrorCallout error={{ code: status.error.code, message: status.error.detail }} />
        )}

        {status.state === 'error' && host.kind === 'ssh' && ['ssh-host-key', 'ssh-host-key-changed'].includes(status.error.code) && (
          <HostKeyPanel hostId={host.id} changed={status.error.code === 'ssh-host-key-changed'} onTrusted={onUpdate} />
        )}

        {status.state === 'error' && host.kind === 'ssh' && status.error.code === 'ssh-auth' && (
          <SshKeyPanel hostId={host.id} destination={host.destination ?? host.name} onUnlocked={onConnect} />
        )}

        {loginLost !== undefined && (
          <>
            <Callout tone="warn" icon={<LockIcon />} title={t('host.loginLost')} role="alert">
              <p>{t('host.loginLostHint')}</p>
              <pre className="details">{loginLost.message}</pre>
            </Callout>
            <SshKeyPanel hostId={host.id} destination={host.destination ?? host.name} onUnlocked={onConnect} />
          </>
        )}

        {status.state === 'connected' && !readable && (
          <>
            <Access status={status} kind={host.kind} onUnlock={onUnlock} />
            <Facts facts={status.facts} />
          </>
        )}

        {readable && status.state === 'connected' && (
          <Tabs
            label={t('tabs.label')}
            active={tab}
            onChange={setTab}
            tabs={[
              ...(uci
                ? [
                    uciTab('zones', 'tabs.zones', () => <ZonesPanel state={uciFirewall} />),
                    uciTab('uci-rules', 'tabs.uciRules', () => <TrafficRulesPanel state={uciFirewall} model={ruleset.model} live={live.info} />),
                    uciTab('redirects', 'tabs.forwards', () => <RedirectsPanel hostId={host.id} state={uciFirewall} model={ruleset.model} live={live.info} />),
                    uciTab('nat', 'tabs.nat', () => <NatPanel state={uciFirewall} model={ruleset.model} live={live.info} />),
                    uciTab('ipsets', 'tabs.ipsets', () => <IpSetsPanel state={uciFirewall} />),
                    uciTab('includes', 'tabs.includes', () => <IncludesPanel hostId={host.id} state={uciFirewall} model={ruleset.model} />),
                    uciTab('uci-history', 'tabs.history', () => (
                      <UciHistoryPanel hostId={host.id} state={uciFirewall} onRestore={(changes, files, version) => setUciPlan({ changes, files, restoredFrom: version })} />
                    )),
                  ]
                : []),
              {
                id: 'rules',
                group: t('tabs.group.firewall'),
                label: t(uci ? 'tabs.fw4' : 'tabs.rules'),
                content:
                  editing !== undefined && ruleset.model !== undefined ? (
                    !fileReady ? (
                      <p className={styles.loading} role="status">
                        <span className="spinner" aria-hidden="true" />
                        {t('editor.readingFile')}
                      </p>
                    ) : editedNode !== undefined || editing.create !== undefined ? (
                      <>
                      {fileSource?.error !== undefined && <ErrorCallout error={fileSource.error} />}
                      <TableEditor
                        hostId={host.id}
                        key={`${editing.family} ${editing.table}`}
                        family={editing.family}
                        name={editing.table}
                        source={source}
                        initialMode={editing.mode}
                        draft={editing.draft}
                        onDraft={(draft) => setEditing((current) => current && { ...current, draft })}
                        problem={editing.problem}
                        changedOnHost={changedOnHost}
                        onReview={(definition) => {
                          setEditing((current) => current && { ...current, sent: definition });
                          const base = source !== undefined && !source.creating ? source.original : undefined;
                          setChanges([{ kind: 'replace', family: editing.family, table: editing.table, definition, ...(base !== undefined && { base }) }]);
                        }}
                        onClose={() => setEditing(undefined)}
                      />
                      </>
                    ) : (
                      <Callout tone="warn" icon={<AlertIcon />} title={t('editor.gone', { table: `${editing.family} ${editing.table}` })}>
                        <button type="button" className="btn btn-sm" onClick={() => setEditing(undefined)}>
                          {t('common.close')}
                        </button>
                      </Callout>
                    )
                  ) : (
                    <div className={styles.rules}>
                      {readOnly ? (
                        <Callout tone="info" icon={<LockIcon />} title={t('platform.uci.title')}>
                          {t('platform.uci.note')}
                        </Callout>
                      ) : (
                        <PersistencePanel hostId={host.id} version={ruleset.model?.readAt} />
                      )}
                      <RulesetView
                        state={ruleset}
                        live={{ info: live.info, error: live.error, seconds: liveSeconds, onSeconds: setLiveSeconds, changed }}
                        actions={
                          readOnly
                            ? undefined
                            : {
                                manualOverride: host.manualOverride,
                                onChange: setChanges,
                                onEdit: (family, table, mode) => setEditing({ family, table, mode }),
                                onCreate: () => setCreating(true),
                              }
                        }
                      />
                    </div>
                  ),
              },
              ...(uci
                ? []
                : [
                  {
                    id: 'forwards',
                    group: t('tabs.group.firewall'),
                    label: t('tabs.forwards'),
                    content: ruleset.model !== undefined ? (
                      <ForwardsPanel
                        hostId={host.id}
                        hostKind={host.kind}
                        model={ruleset.model}
                        live={live.info}
                        onChange={setChanges}
                        onShowChain={(anchor) => {
                          setScrollTarget(anchor);
                          setTab('rules');
                        }}
                      />
                    ) : (
                      <Listing state={ruleset} />
                    ),
                  },
                  ]),
              {
                id: 'path',
                group: t('tabs.group.firewall'),
                label: t('tabs.path'),
                content:
                  ruleset.model !== undefined ? (
                    <PacketPathView
                      model={ruleset.model}
                      onShowChain={(anchor) => {
                        setScrollTarget(anchor);
                        setTab('rules');
                      }}
                    />
                  ) : (
                    <Listing state={ruleset} />
                  ),
              },
              {
                id: 'trace',
                group: t('tabs.group.firewall'),
                label: t('tabs.trace'),
                content: (
                  <TracePanel
                    hostId={host.id}
                    hostKind={host.kind}
                    session={traceSession}
                    onSession={setTraceSession}
                    onShowChain={(anchor) => {
                      setScrollTarget(anchor);
                      setTab('rules');
                    }}
                  />
                ),
              },
              {
                id: 'logs',
                group: t('tabs.group.firewall'),
                label: t('tabs.logs'),
                content:
                  host.kind === 'sandbox' ? (
                    <Callout tone="info" icon={<InfoIcon />} title={t('log.sandbox')}>
                      {t('log.sandboxHint')}
                    </Callout>
                  ) : (
                    <PacketLogPanel
                      hostId={host.id}
                      active={tab === 'logs' && loginLost === undefined}
                      model={ruleset.model}
                      live={live.info}
                      onShowChain={(anchor) => {
                        setScrollTarget(anchor);
                        setTab('rules');
                      }}
                      origin={logOrigin}
                    />
                  ),
              },
              {
                id: 'geoip',
                group: t('tabs.group.firewall'),
                label: t('tabs.geoip'),
                content: (
                  <GeoIpPanel
                    hostId={host.id}
                    hostName={host.name}
                    zones={uci ? (uciFirewall.firewall?.zones.map((zone) => zone.name) ?? []) : undefined}
                    onChanged={() => {
                      ruleset.reload();
                      if (!uci) return;
                      // GeoIP's rules go first, which renames the anonymous sections other changes waiting here point to.
                      if (uciFirewall.pending.length > 0) setUciStale(true);
                      else uciFirewall.reload({ discard: true });
                    }}
                  />
                ),
              },
              ...(uci
                ? []
                : [
                  {
                    id: 'history',
                    group: t('tabs.group.firewall'),
                    label: t('tabs.history'),
                    content: (
                      <HistoryPanel
                        hostId={host.id}
                        model={ruleset.model}
                        canRestore={!readOnly}
                        onRestore={(restore, version) => {
                          setRestoredFrom(version);
                          setChanges(restore);
                        }}
                      />
                    ),
                  },
                  ]),
              { id: 'text', group: t('tabs.group.firewall'), label: t('tabs.text'), content: <Listing state={ruleset} /> },
              { id: 'system', group: t('tabs.group.host'), label: t('tabs.system'), content: <Facts facts={status.facts} /> },
              { id: 'settings', group: t('tabs.group.host'), label: t('tabs.settings'), content: <HostSettings hostId={host.id} /> },
            ]}
          />
        )}
        <NewTableDialog
          open={creating}
          existing={ruleset.model?.ruleset.tables.map((node) => ({ family: node.table.family, name: node.table.name })) ?? []}
          remote={host.kind === 'ssh'}
          onCreate={(family, table, create) => {
            setCreating(false);
            setEditing({ family, table, mode: 'visual', create });
          }}
          onClose={() => setCreating(false)}
        />
        <UciPlanDialog
          hostId={host.id}
          hostName={host.name}
          changes={uciPlan?.changes}
          base={uciFirewall.hash}
          files={uciPlan?.files}
          restoredFrom={uciPlan?.restoredFrom}
          onClose={(result) => {
            setUciPlan(undefined);
            if (result.view?.state === 'confirmed') uciFirewall.reload({ discard: true });
            if (result.view !== undefined && result.view.state !== 'planned' && result.view.state !== 'invalid') ruleset.reload();
            if (result.error?.code === 'ruleset-changed') setUciStale(true);
          }}
        />
        <DeploymentDialog
          hostId={host.id}
          hostName={host.name}
          changes={changes}
          restoredFrom={restoredFrom}
          onClose={(result) => {
            setChanges(undefined);
            setRestoredFrom(undefined);
            if (result.changed) ruleset.reload();
            if (editing?.sent === undefined) return;
            const sent = editing.sent;
            if (result.view?.state === 'confirmed') setEditing(undefined);
            else setEditing((current) => current && { ...current, problem: rejection(result, sent) });
          }}
        />
      </section>
    </ErrorVarsProvider>
  );
}

function Listing({ state }: { state: RulesetState }) {
  const { t } = useI18n();
  if (state.model !== undefined) return <ListingView text={state.model.text} />;
  if (state.error !== undefined) return <ErrorCallout error={state.error} />;
  return (
    <p className={styles.loading} role="status">
      <span className="spinner" aria-hidden="true" />
      {t('ruleset.loading')}
    </p>
  );
}

function Access({ status, kind, onUnlock }: { status: Connected; kind: HostKind; onUnlock: HostViewProps['onUnlock'] }) {
  const { t } = useI18n();
  const { privilege, facts } = status;

  if (facts.nft === undefined) {
    return <Callout tone="danger" icon={<AlertIcon />} title={t('access.nftMissing')} />;
  }
  if (privilege.kind === 'none') return <NoAccess privilege={privilege} facts={facts} kind={kind} />;
  // Full access shows as a badge in the header; what is left is the password prompt.
  return <PasswordPrompt onUnlock={onUnlock} />;
}

/** Where sudo membership comes from on common distributions. */
function sudoGroup(osId: string | undefined): string | undefined {
  if (osId === undefined) return undefined;
  if (['debian', 'ubuntu', 'linuxmint', 'pop', 'raspbian', 'kali'].includes(osId)) return 'sudo';
  if (['fedora', 'rhel', 'centos', 'rocky', 'almalinux', 'ol', 'amzn', 'arch'].includes(osId)) return 'wheel';
  return undefined;
}

function NoAccess({ privilege, facts, kind }: { privilege: Extract<Privilege, { kind: 'none' }>; facts: HostFacts; kind: HostKind }) {
  const { t } = useI18n();
  const user = facts.user || `uid ${facts.uid}`;
  const raw = privilege.detail.trim();

  let title: string;
  let hints: string[];
  if (privilege.reason === 'sudo-not-allowed') {
    const group = sudoGroup(facts.os?.id);
    title = t('access.notAllowedTitle', { user });
    hints = [group ? t('access.notAllowedHintGroup', { user, group }) : t('access.notAllowedHint', { user })];
    // sudo checks the groups of the process that runs it, i.e. of hopdeck itself.
    if (kind === 'local') hints.push(t('access.restartNote'));
  } else if (privilege.reason === 'sudo-missing') {
    title = t('access.sudoMissingTitle');
    hints = [t('access.sudoMissingHint')];
  } else {
    title = t('access.noneTitle');
    hints = [t('access.noneHint')];
  }

  return (
    <Callout tone="warn" icon={<AlertIcon />} title={title}>
      {hints.map((hint) => (
        <p key={hint}>{hint}</p>
      ))}
      {raw !== '' && (
        <div>
          <p className="details-label">{t('error.original')}</p>
          <pre className="details">{raw}</pre>
        </div>
      )}
    </Callout>
  );
}

function PasswordPrompt({ onUnlock }: { onUnlock: HostViewProps['onUnlock'] }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setError(null);
    try {
      await onUnlock(String(new FormData(form).get('password') ?? ''));
    } catch (caught) {
      setError(toErrorInfo(caught));
      form.reset();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Callout tone="warn" icon={<LockIcon />} title={t('access.passwordTitle')}>
      <p>{t('access.passwordHint')}</p>
      <form className={styles.passwordForm} onSubmit={submit}>
        <PasswordField
          className={styles.passwordField}
          wide
          hiddenLabel
          label={t('access.passwordLabel')}
          name="password"
          placeholder={t('access.passwordLabel')}
          autoComplete="off"
          required
        />
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy && <span className="spinner" aria-hidden="true" />}
          {t('access.unlock')}
        </button>
      </form>
      {error !== null && (
        <div className={styles.error} role="alert">
          <p className={styles.errorTitle}>{errorTitle(t, error.code)}</p>
          <ErrorBody error={error} />
        </div>
      )}
    </Callout>
  );
}

const PLATFORM_NAMES: Record<PlatformId, string> = { linux: 'Linux', openwrt: 'OpenWrt' };

function Facts({ facts }: { facts: HostFacts }) {
  const { t } = useI18n();
  return (
    <div className="card">
      <h2 className={styles.cardTitle}>{t('facts.title')}</h2>
      <dl className={styles.facts}>
        <dt>{t('facts.os')}</dt>
        <dd>{facts.os?.name || t('facts.unknown')}</dd>
        <dt>{t('facts.platform')}</dt>
        <dd>{PLATFORM_NAMES[facts.platform]}</dd>
        <dt>{t('facts.kernel')}</dt>
        <dd className="mono">{facts.kernel}</dd>
        <dt>{t('facts.nft')}</dt>
        <dd>{facts.nft ? <span className="mono">{facts.nft.version}</span> : t('facts.notInstalled')}</dd>
        {facts.nft && (
          <>
            <dt>{t('facts.nftPath')}</dt>
            <dd className="mono">{facts.nft.path}</dd>
          </>
        )}
        <dt>{t('facts.systemd')}</dt>
        <dd>{t(facts.systemd ? 'facts.yes' : 'facts.no')}</dd>
        <dt>{t('facts.hostname')}</dt>
        <dd className="mono">{facts.hostname}</dd>
        <dt>{t('facts.user')}</dt>
        <dd className="mono">{facts.user ? `${facts.user} (uid ${facts.uid})` : `uid ${facts.uid}`}</dd>
      </dl>
    </div>
  );
}
