// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import {
  emptyGeoConfig,
  GEO_REFRESH,
  GEOIP_TABLE,
  geoProblems,
  newGeoPolicy,
  nextPolicyId,
  type DeploymentView,
  type GeoHostState,
  type GeoIpConfig,
  type GeoPlan,
  type GeoPolicy,
  type GeoSource,
  type GeoSourceStatus,
  type UciPlanView,
} from '@hopdeck/core';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { Callout } from '../components/Callout.tsx';
import { ErrorCallout, toErrorInfo, type ErrorInfo } from '../components/ErrorCallout.tsx';
import { AlertIcon, CheckIcon, EditIcon, InfoIcon, PlusIcon, RefreshIcon, TrashIcon } from '../components/icons.tsx';
import { useI18n } from '../i18n/I18nProvider.tsx';
import { DeploymentDialog } from '../firewall/deploy/DeploymentDialog.tsx';
import table from '../openwrt/OpenWrt.module.css';
import { UciPlanDialog } from '../openwrt/UciPlanDialog.tsx';
import { countryName } from './countries.ts';
import { geoProblemText, GeoPolicyDialog } from './GeoPolicyDialog.tsx';
import styles from './GeoIp.module.css';

interface GeoIpPanelProps {
  hostId: string;
  hostName: string;
  /** On OpenWrt, the firewall's zones: the policies become UCI sections of fw4's, for these zones. */
  zones?: string[] | undefined;
  /** After a kept change, the rules are read again. */
  onChanged(): void;
}

/**
 * GeoIP: policies by country, which hopdeck turns into a table of its own,
 * inet hopdeck_geoip, that can only drop. The countries' ranges come from the
 * registries or DB-IP, fetched by the panel; the policies are kept on the host.
 */
export function GeoIpPanel({ hostId, hostName, zones, onChanged }: GeoIpPanelProps) {
  const { t, locale } = useI18n();
  const [saved, setSaved] = useState<GeoHostState>();
  const [config, setConfig] = useState<GeoIpConfig>(emptyGeoConfig());
  const [sources, setSources] = useState<GeoSourceStatus[]>();
  const [exceptions, setExceptions] = useState('');
  const [dialog, setDialog] = useState<{ policy: GeoPolicy; isNew: boolean; opening: number }>();
  const [busy, setBusy] = useState<'fetch' | 'plan' | 'refresh'>();
  const [error, setError] = useState<ErrorInfo>();
  const [notice, setNotice] = useState<string>();
  const [deploy, setDeploy] = useState<{ view: DeploymentView; lockout?: GeoPlan['lockout'] }>();
  const [uciDeploy, setUciDeploy] = useState<{ view: UciPlanView; lockout?: GeoPlan['lockout'] }>();
  const uci = zones !== undefined;
  const base = `/hosts/${encodeURIComponent(hostId)}/geoip`;

  const load = useCallback(async () => {
    try {
      const state = await api.get<GeoHostState>(base);
      setSaved(state);
      setConfig(state.config);
      setExceptions(state.config.exceptions.join('\n'));
      setSources((await api.get<{ sources: GeoSourceStatus[] }>('/geoip/sources')).sources);
      setError(undefined);
    } catch (caught) {
      setError(toErrorInfo(caught));
    }
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  // While the host's update runs, look again every few seconds.
  const running = saved?.timer?.last?.result === 'running';
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      void api.get<GeoHostState>(base).then((state) => setSaved((current) => current && { ...current, ...(state.timer !== undefined && { timer: state.timer }) }), () => undefined);
    }, 4000);
    return () => clearInterval(timer);
  }, [running, base]);

  async function refreshNow(how: 'timer' | 'refresh') {
    setBusy('refresh');
    setError(undefined);
    try {
      const state = await api.post<GeoHostState>(`${base}/${how}`);
      setSaved((current) => current && { ...current, ...state, config: current.config });
      onChanged();
    } catch (caught) {
      setError(toErrorInfo(caught));
    } finally {
      setBusy(undefined);
    }
  }

  const full: GeoIpConfig = { ...config, exceptions: exceptions.split(/[\s,]+/).filter((item) => item !== '') };
  const source = sources?.find((entry) => entry.source === config.source);
  const changed = saved !== undefined && JSON.stringify(full) !== JSON.stringify(saved.config);
  const problems = geoProblems(full, source?.countries === undefined ? undefined : new Set(Object.keys(source.countries)));
  const enabled = full.policies.some((policy) => policy.enabled);
  // The table follows the policies; a missing one with policies on is something to deploy too.
  const outOfStep = saved !== undefined && enabled !== saved.tablePresent;
  // The panel's data is of another release than what the host has: to review, unless something else refreshes it.
  const isOld = (release: { source?: GeoSource; version?: string | undefined } | undefined) => source?.version !== undefined && (release?.source !== config.source || release.version !== source.version);
  const countrySets = saved?.countrySets ?? [];
  const outdated =
    (enabled && saved?.tablePresent === true && isOld(saved.config.applied)) ||
    countrySets.some((set) => set.editable && isOld({ ...(set.source !== undefined && { source: set.source }), version: set.release }));
  const number = new Intl.NumberFormat(locale);

  async function refresh(which: GeoSource) {
    setBusy('fetch');
    setError(undefined);
    try {
      setSources((await api.post<{ sources: GeoSourceStatus[] }>(`/geoip/sources/${which}/refresh`)).sources);
    } catch (caught) {
      setError(toErrorInfo(caught));
      setSources((await api.get<{ sources: GeoSourceStatus[] }>('/geoip/sources').catch(() => undefined))?.sources);
    } finally {
      setBusy(undefined);
    }
  }

  async function review() {
    setBusy('plan');
    setError(undefined);
    setNotice(undefined);
    try {
      const plan = await api.post<GeoPlan>(`${base}/plan`, { config: full });
      if (plan.deployment !== undefined) setDeploy({ view: plan.deployment, ...(plan.lockout !== undefined && { lockout: plan.lockout }) });
      else if (plan.uciPlan !== undefined) setUciDeploy({ view: plan.uciPlan, ...(plan.lockout !== undefined && { lockout: plan.lockout }) });
      else {
        setNotice(t('geoip.savedOnly'));
        await load();
      }
      // A first plan fetches the data.
      setSources((await api.get<{ sources: GeoSourceStatus[] }>('/geoip/sources')).sources);
    } catch (caught) {
      setError(toErrorInfo(caught));
    } finally {
      setBusy(undefined);
    }
  }

  const setPolicies = (policies: GeoPolicy[]) => setConfig((current) => ({ ...current, policies }));
  const scope = (policy: GeoPolicy) =>
    [
      policy.hooks.map((hook) => t(`geoip.hook.short.${hook}`)).join(', '),
      policy.ports === undefined ? '' : `${policy.ports.protocols.join('+')} ${policy.ports.ports}`,
      ...(uci
        ? [(policy.zones ?? []).length === 0 ? 'wan' : policy.zones!.join(', ')]
        : [policy.interfaces.length === 0 ? '' : policy.interfaces.join(', '), policy.ctStates.length === 0 ? t('geoip.allStates') : `ct ${policy.ctStates.join(',')}`]),
    ].filter((part) => part !== '');

  if (saved === undefined) return error === undefined ? <p className={table.note}>{t('geoip.loading')}</p> : <ErrorCallout error={error} />;

  return (
    <div className={table.panel}>
      <p className={table.note}>{t(uci ? 'geoip.intro.uci' : 'geoip.intro')}</p>

      <section className={`card ${styles.source}`}>
        <h3 className={styles.heading}>{t('geoip.source')}</h3>
        <div className={styles.sources}>
          {(['rir', 'dbip'] as const).map((which) => {
            const status = sources?.find((entry) => entry.source === which);
            return (
              <label key={which} className={styles.sourceOption}>
                <input type="radio" name="geo-source" checked={config.source === which} onChange={() => setConfig((current) => ({ ...current, source: which }))} />
                <span>
                  <strong>{t(`geoip.source.${which}`)}</strong>
                  <span className={styles.sourceNote}>{t(`geoip.source.${which}.note`)}</span>
                  <span className={styles.sourceNote}>
                    {status?.version === undefined
                      ? t('geoip.source.none')
                      : t('geoip.source.version', { version: status.version, fetched: new Date(status.fetchedAt!).toLocaleString(locale), countries: Object.keys(status.countries ?? {}).length })}
                  </span>
                  {status?.error !== undefined && <span className={`${styles.sourceNote} ${styles.bad}`}>{status.error}</span>}
                </span>
              </label>
            );
          })}
        </div>
        <div>
          <button type="button" className="btn btn-sm" disabled={busy !== undefined} onClick={() => void refresh(config.source)}>
            {busy === 'fetch' ? <span className="spinner" aria-hidden="true" /> : <RefreshIcon />}
            {t(source?.version === undefined ? 'geoip.fetch' : 'geoip.refresh')}
          </button>
          {busy === 'fetch' && <span className={styles.sourceNote}> {t('geoip.fetching')}</span>}
        </div>
        {config.source === 'dbip' && (
          <p className={styles.attribution}>
            {/* DB-IP's licence, CC BY 4.0, asks for this link where its data is used. */}
            <a href="https://db-ip.com" target="_blank" rel="noreferrer">
              IP Geolocation by DB-IP
            </a>{' '}
            · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>
          </p>
        )}
      </section>

      <div className={table.bar}>
        <button type="button" className="btn btn-primary" onClick={() => setDialog({ policy: newGeoPolicy(nextPolicyId(config.policies)), isNew: true, opening: Date.now() })}>
          <PlusIcon />
          {t('geoip.add')}
        </button>
      </div>
      {config.policies.length === 0 ? (
        <p className={table.note}>{t('geoip.none')}</p>
      ) : (
        <table className={table.table}>
          <thead>
            <tr>
              <th aria-label={t('geoip.policy.enabled')} />
              <th>{t('geoip.policy.name')}</th>
              <th>{t('geoip.policy.kind')}</th>
              <th>{t('geoip.policy.countries')}</th>
              <th>{t('geoip.policy.traffic')}</th>
              <th className={table.numeric}>{t('geoip.ranges')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {config.policies.map((policy, index) => {
              const ranges = policy.countries.reduce((sum, cc) => sum + (source?.countries?.[cc]?.v4 ?? 0) + (source?.countries?.[cc]?.v6 ?? 0), 0);
              const own = problems.filter((problem) => problem.policy === policy.id);
              return (
                <tr key={policy.id} className={policy.enabled ? '' : table.off}>
                  <td>
                    <input type="checkbox" checked={policy.enabled} aria-label={t('geoip.policy.enabled')} title={t('geoip.policy.enabled')}
                      onChange={(event) => setPolicies(config.policies.map((other, at) => (at === index ? { ...other, enabled: event.target.checked } : other)))} />
                  </td>
                  <td className={`${table.name} ${table.nowrap}`}>
                    {policy.name || <span className={table.muted}>{policy.id}</span>}
                    {own.length > 0 && <div className={styles.bad}>{own.map((problem) => geoProblemText(t, problem)).join(' ')}</div>}
                  </td>
                  <td className={table.nowrap}>{t(`geoip.kind.short.${policy.kind}`)}</td>
                  <td title={policy.countries.map((cc) => countryName(locale, cc)).join(', ')} className={table.mono}>
                    {policy.countries.join(' ')}
                  </td>
                  <td className={table.mono}>{scope(policy).join(' · ')}</td>
                  <td className={table.numeric}>{source?.countries === undefined ? <span className={table.muted}>–</span> : number.format(ranges)}</td>
                  <td className={table.actionsCell}>
                    <span className={table.buttons}>
                      <button type="button" className="btn btn-ghost btn-sm btn-icon" title={t('uci.edit')} aria-label={t('uci.edit')} onClick={() => setDialog({ policy, isNew: false, opening: Date.now() })}>
                        <EditIcon />
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm btn-icon btn-danger" title={t('uci.remove')} aria-label={t('uci.remove')}
                        onClick={() => {
                          if (window.confirm(t('geoip.removeConfirm', { name: policy.name || policy.id }))) setPolicies(config.policies.filter((_, at) => at !== index));
                        }}>
                        <TrashIcon />
                      </button>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {countrySets.length > 0 && (
        <section className={styles.exceptions}>
          <h3 className={styles.heading}>{t('geoip.sets')}</h3>
          <p className={table.note}>{t('geoip.setsHint')}</p>
          <table className={table.table}>
            <thead>
              <tr>
                <th>{t('geoip.sets.table')}</th>
                <th>{t('geoip.policy.countries')}</th>
                <th>{t('rule.ipVersion')}</th>
                <th className={table.numeric}>{t('geoip.ranges')}</th>
                <th>{t('geoip.sets.release')}</th>
              </tr>
            </thead>
            <tbody>
              {countrySets.map((set) => (
                <tr key={`${set.family} ${set.table} ${set.name}`}>
                  <td className={`${table.mono} ${table.nowrap}`}>{set.family} {set.table}</td>
                  <td className={table.mono} title={set.countries.map((cc) => countryName(locale, cc)).join(', ')}>{set.countries.join(' ')}</td>
                  <td>{set.name.endsWith('_v6') ? 'IPv6' : 'IPv4'}</td>
                  <td className={table.numeric}>{number.format(set.networks)}</td>
                  <td>
                    {set.source === undefined ? <span className={table.muted}>{t('geoip.sets.unknown')}</span> : `${t(`geoip.source.${set.source}`)}, ${set.release}`}
                    {!set.editable && <div className={styles.bad}>{t('geoip.sets.notManaged')}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <label className={styles.exceptions}>
        <span className={styles.heading}>{t('geoip.exceptions')}</span>
        <textarea className="input mono" rows={3} value={exceptions} placeholder="203.0.113.7, 198.51.100.0/24" spellCheck={false} onChange={(event) => setExceptions(event.target.value)} />
        <span className={table.note}>{t('geoip.exceptionsHint')}</span>
        {problems.filter((problem) => problem.field === 'exceptions').map((problem) => (
          <span key={problem.value} className={styles.bad}>{geoProblemText(t, problem)}</span>
        ))}
      </label>

      <section className={`card ${styles.source}`}>
        <h3 className={styles.heading}>{t('geoip.refreshMode')}</h3>
        <div className={styles.sources}>
          {/* OpenWrt has no timer of hopdeck's: fw4 reads the sets' files, which the panel writes. */}
          {GEO_REFRESH.filter((mode) => !uci || mode !== 'host').map((mode) => (
            <label key={mode} className={styles.sourceOption}>
              <input type="radio" name="geo-refresh" checked={config.refresh === mode} onChange={() => setConfig((current) => ({ ...current, refresh: mode }))} />
              <span>
                <strong>{t(`geoip.refresh.${mode}`)}</strong>
                <span className={styles.sourceNote}>{t(`geoip.refresh.${mode}.note`)}</span>
              </span>
            </label>
          ))}
        </div>
        {saved.config.applied !== undefined && (
          <p className={styles.sourceNote}>
            {t('geoip.applied', { source: t(`geoip.source.${saved.config.applied.source}`), version: saved.config.applied.version, at: new Date(saved.config.applied.at).toLocaleString(locale) })}
          </p>
        )}
        {saved.config.refresh === 'panel' && (
          <div className={styles.status}>
            {saved.auto !== undefined && (
              <span className={saved.auto.result === 'error' ? styles.bad : styles.sourceNote}>
                {t(`geoip.auto.${saved.auto.result}`, { at: new Date(saved.auto.at).toLocaleString(locale) })} {saved.auto.detail}
              </span>
            )}
            <button type="button" className="btn btn-sm" disabled={busy !== undefined} onClick={() => void refreshNow('refresh')}>
              {busy === 'refresh' ? <span className="spinner" aria-hidden="true" /> : <RefreshIcon />}
              {t('geoip.auto.now')}
            </button>
          </div>
        )}
        {saved.config.refresh === 'host' && (
          <div className={styles.status}>
            {saved.timerError !== undefined && <span className={styles.bad}>{saved.timerError}</span>}
            {saved.timer !== undefined && (
              <>
                <span className={styles.sourceNote}>
                  {saved.timer.installed ? t(`geoip.timer.${saved.timer.how ?? 'systemd'}`) : t('geoip.timer.absent')}
                  {saved.timer.missing.length > 0 && ` ${t('geoip.timer.missing', { tools: saved.timer.missing.join(', ') })}`}
                </span>
                {saved.timer.last !== undefined && (
                  <span className={saved.timer.last.result === 'error' ? styles.bad : styles.sourceNote}>
                    {t(`geoip.timer.last.${saved.timer.last.result}`, { at: new Date(saved.timer.last.at).toLocaleString(locale), version: saved.timer.last.version })}{' '}
                    {/* The script says "138 ranges" when it is done; anything else, an error above all, as it said it. */}
                    {saved.timer.last.result === 'ok' && /^\d+ ranges$/.test(saved.timer.last.detail)
                      ? t('geoip.timer.ranges', { count: Number.parseInt(saved.timer.last.detail, 10), formatted: number.format(Number.parseInt(saved.timer.last.detail, 10)) })
                      : saved.timer.last.detail}
                  </span>
                )}
                {saved.timer.installed && (
                  <button type="button" className="btn btn-sm" disabled={busy !== undefined || running} onClick={() => void refreshNow('timer')}>
                    {busy === 'refresh' || running ? <span className="spinner" aria-hidden="true" /> : <RefreshIcon />}
                    {t('geoip.timer.run')}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </section>

      <div className={table.bar}>
        <span className={table.note}>
          {uci ? t(saved.tablePresent ? 'geoip.uci.present' : 'geoip.uci.absent') : t(saved.tablePresent ? 'geoip.tablePresent' : 'geoip.tableAbsent')}
          {changed && ` ${t('geoip.unsaved')}`}
          {!changed && outdated && ` ${t('geoip.outdated', { version: source!.version! })}`}
        </span>
        <button type="button" className="btn btn-primary" disabled={busy !== undefined || problems.length > 0 || (!changed && !outOfStep && !outdated)} onClick={() => void review()}>
          {busy === 'plan' && <span className="spinner" aria-hidden="true" />}
          {t('geoip.review')}
        </button>
      </div>
      {busy === 'plan' && source?.version === undefined && <p className={table.note}>{t('geoip.fetching')}</p>}
      {notice !== undefined && <Callout tone="ok" icon={<CheckIcon />} title={notice} />}
      {error !== undefined && <ErrorCallout error={error} />}

      {dialog !== undefined && (
        <GeoPolicyDialog
          policy={dialog.policy}
          isNew={dialog.isNew}
          opening={dialog.opening}
          countries={source?.countries}
          zones={zones}
          onSave={(policy) => setPolicies(dialog.isNew ? [...config.policies, policy] : config.policies.map((other) => (other.id === policy.id ? policy : other)))}
          onClose={() => setDialog(undefined)}
        />
      )}
      <UciPlanDialog
        hostId={hostId}
        hostName={hostName}
        changes={undefined}
        base={undefined}
        prepared={uciDeploy?.view}
        warning={
          uciDeploy?.lockout !== undefined ? (
            <Callout tone="danger" icon={<AlertIcon />} title={t('geoip.lockout', { address: uciDeploy.lockout.address, policies: uciDeploy.lockout.policies.join(', ') })} role="alert">
              {t('geoip.lockoutHint')}
            </Callout>
          ) : uciDeploy !== undefined ? (
            <Callout tone="info" icon={<InfoIcon />} title={t('geoip.uci.deployNote')} />
          ) : undefined
        }
        onClose={(result) => {
          setUciDeploy(undefined);
          if (result.view !== undefined && result.view.state !== 'planned' && result.view.state !== 'invalid') {
            onChanged();
            void load();
          }
        }}
      />
      <DeploymentDialog
        hostId={hostId}
        hostName={hostName}
        changes={undefined}
        prepared={deploy?.view}
        warning={
          deploy?.lockout !== undefined ? (
            <Callout tone="danger" icon={<AlertIcon />} title={t('geoip.lockout', { address: deploy.lockout.address, policies: deploy.lockout.policies.join(', ') })} role="alert">
              {t('geoip.lockoutHint')}
            </Callout>
          ) : deploy?.view.tables.some((changed) => changed.name === GEOIP_TABLE) === true ? (
            <Callout tone="info" icon={<InfoIcon />} title={t('geoip.deployNote')} />
          ) : undefined
        }
        onClose={(result) => {
          setDeploy(undefined);
          if (result.changed) {
            onChanged();
            void load();
          }
        }}
      />
    </div>
  );
}
