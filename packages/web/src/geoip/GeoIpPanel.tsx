// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { emptyGeoConfig, geoProblems, newGeoPolicy, nextPolicyId, type DeploymentView, type GeoIpConfig, type GeoPlan, type GeoPolicy, type GeoSource, type GeoSourceStatus } from '@hopdeck/core';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { Callout } from '../components/Callout.tsx';
import { ErrorCallout, toErrorInfo, type ErrorInfo } from '../components/ErrorCallout.tsx';
import { AlertIcon, CheckIcon, EditIcon, InfoIcon, PlusIcon, RefreshIcon, TrashIcon } from '../components/icons.tsx';
import { useI18n } from '../i18n/I18nProvider.tsx';
import { DeploymentDialog } from '../firewall/deploy/DeploymentDialog.tsx';
import table from '../openwrt/OpenWrt.module.css';
import { countryName, geoProblemText, GeoPolicyDialog } from './GeoPolicyDialog.tsx';
import styles from './GeoIp.module.css';

interface GeoIpPanelProps {
  hostId: string;
  hostName: string;
  /** After a kept change, the rules are read again. */
  onChanged(): void;
}

/**
 * GeoIP: policies by country, which hopdeck turns into a table of its own,
 * inet hopdeck_geoip, that can only drop. The countries' ranges come from the
 * registries or DB-IP, fetched by the panel; the policies are kept on the host.
 */
export function GeoIpPanel({ hostId, hostName, onChanged }: GeoIpPanelProps) {
  const { t, locale } = useI18n();
  const [saved, setSaved] = useState<{ config: GeoIpConfig; tablePresent: boolean }>();
  const [config, setConfig] = useState<GeoIpConfig>(emptyGeoConfig());
  const [sources, setSources] = useState<GeoSourceStatus[]>();
  const [exceptions, setExceptions] = useState('');
  const [dialog, setDialog] = useState<{ policy: GeoPolicy; isNew: boolean; opening: number }>();
  const [busy, setBusy] = useState<'fetch' | 'plan'>();
  const [error, setError] = useState<ErrorInfo>();
  const [notice, setNotice] = useState<string>();
  const [deploy, setDeploy] = useState<{ view: DeploymentView; lockout?: GeoPlan['lockout'] }>();
  const base = `/hosts/${encodeURIComponent(hostId)}/geoip`;

  const load = useCallback(async () => {
    try {
      const state = await api.get<{ config: GeoIpConfig; tablePresent: boolean }>(base);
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

  const full: GeoIpConfig = { ...config, exceptions: exceptions.split(/[\s,]+/).filter((item) => item !== '') };
  const source = sources?.find((entry) => entry.source === config.source);
  const changed = saved !== undefined && JSON.stringify(full) !== JSON.stringify(saved.config);
  const problems = geoProblems(full, source?.countries === undefined ? undefined : new Set(Object.keys(source.countries)));
  const enabled = full.policies.some((policy) => policy.enabled);
  // The table follows the policies; a missing one with policies on is something to deploy too.
  const outOfStep = saved !== undefined && enabled !== saved.tablePresent;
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
      policy.interfaces.length === 0 ? '' : policy.interfaces.join(', '),
      policy.ctStates.length === 0 ? t('geoip.allStates') : `ct ${policy.ctStates.join(',')}`,
    ].filter((part) => part !== '');

  if (saved === undefined) return error === undefined ? <p className={table.note}>{t('geoip.loading')}</p> : <ErrorCallout error={error} />;

  return (
    <div className={table.panel}>
      <p className={table.note}>{t('geoip.intro')}</p>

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

      <label className={styles.exceptions}>
        <span className={styles.heading}>{t('geoip.exceptions')}</span>
        <textarea className="input mono" rows={3} value={exceptions} placeholder="203.0.113.7, 198.51.100.0/24" spellCheck={false} onChange={(event) => setExceptions(event.target.value)} />
        <span className={table.note}>{t('geoip.exceptionsHint')}</span>
        {problems.filter((problem) => problem.field === 'exceptions').map((problem) => (
          <span key={problem.value} className={styles.bad}>{geoProblemText(t, problem)}</span>
        ))}
      </label>

      <div className={table.bar}>
        <span className={table.note}>
          {saved.tablePresent ? t('geoip.tablePresent') : t('geoip.tableAbsent')}
          {changed && ` ${t('geoip.unsaved')}`}
        </span>
        <button type="button" className="btn btn-primary" disabled={busy !== undefined || problems.length > 0 || (!changed && !outOfStep)} onClick={() => void review()}>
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
          onSave={(policy) => setPolicies(dialog.isNew ? [...config.policies, policy] : config.policies.map((other) => (other.id === policy.id ? policy : other)))}
          onClose={() => setDialog(undefined)}
        />
      )}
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
          ) : deploy !== undefined ? (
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
