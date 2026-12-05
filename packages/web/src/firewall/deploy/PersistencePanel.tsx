// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import type { PersistedTable, PersistenceStatus, PersistResult } from '@hopdeck/core';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { Callout } from '../../components/Callout.tsx';
import { ErrorCallout, toErrorInfo, type ErrorInfo } from '../../components/ErrorCallout.tsx';
import { AlertIcon, CheckIcon } from '../../components/icons.tsx';
import { useI18n } from '../../i18n/I18nProvider.tsx';
import type { MessageKey } from '../../i18n/locales.ts';
import styles from './Persistence.module.css';

const STATES: Record<PersistedTable['state'], MessageKey> = {
  saved: 'persist.state.saved',
  differs: 'persist.state.differs',
  missing: 'persist.state.missing',
  unclear: 'persist.state.unclear',
};

/**
 * What survives a reboot: where the files nft loads at boot define each
 * managed table, and whether they define it as it is live.
 * `version` changes whenever the ruleset was read again.
 */
export function PersistencePanel({ hostId, version }: { hostId: string; version: unknown }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<PersistenceStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo>();
  const [result, setResult] = useState<PersistResult>();
  const path = `/hosts/${encodeURIComponent(hostId)}/persistence`;

  const load = useCallback(async () => {
    try {
      setStatus((await api.get<{ persistence: PersistenceStatus }>(path)).persistence);
      setError(undefined);
    } catch (caught) {
      setError(toErrorInfo(caught));
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load, version]);

  async function act(action: 'save' | 'service', table?: PersistedTable) {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const done = await api.post<{ persistence: PersistenceStatus; result?: PersistResult }>(`${path}/${action}`, table && { family: table.family, name: table.name });
      setStatus(done.persistence);
      setResult(done.result);
    } catch (caught) {
      setError(toErrorInfo(caught));
    } finally {
      setBusy(false);
    }
  }

  if (error !== undefined && status === undefined) return <ErrorCallout error={error} />;
  // Nothing managed, nothing to keep across a reboot.
  if (status === undefined || (status.tables.length === 0 && status.problem === undefined)) return null;

  const file = status.mainConfig ?? '';
  const unsaved = status.tables.some((table) => table.state !== 'saved');
  const allGood = status.problem === undefined && status.serviceEnabled !== false && !unsaved;
  const newTables = status.newTables?.kind === 'directory' ? t('persist.newTables.directory', { directory: status.newTables.directory }) : t('persist.newTables.main', { file });

  return (
    <section className={`card ${styles.panel}`}>
      <h2 className={styles.title}>
        {allGood ? <CheckIcon className={styles.ok} /> : <AlertIcon className={styles.warn} />}
        {t('persist.title')}
      </h2>

      {status.problem !== undefined && (
        <Callout tone="warn" icon={<AlertIcon />} title={t('persist.unavailable')}>
          <pre className="details">{status.problem.detail}</pre>
        </Callout>
      )}

      {status.problem === undefined && (
        <p className={styles.intro}>
          {t('persist.where', { file })} {newTables}
          {status.source === 'guess' && ` ${t('persist.guess')}`}
        </p>
      )}

      {status.serviceEnabled === false && (
        <Callout tone="warn" icon={<AlertIcon />} title={t('persist.serviceOff.title')}>
          <p>{t('persist.serviceOff', { file })}</p>
          <div>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void act('service')}>
              {t('persist.enableService')}
            </button>
          </div>
        </Callout>
      )}

      <ul className={styles.tables}>
        {status.tables.map((table) => (
          <li key={`${table.family} ${table.name}`} className={styles.table}>
            <span className={`${styles.state} ${table.state === 'saved' ? styles.stateOk : styles.stateWarn}`}>{t(STATES[table.state])}</span>
            <span className="mono">
              {table.family} {table.name}
            </span>
            {table.file !== undefined && <span className={styles.file}>{table.line === undefined ? table.file : `${table.file}:${table.line}`}</span>}
            {(table.state === 'differs' || table.state === 'missing') && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => {
                  const where = table.file ?? (status.newTables?.kind === 'directory' ? status.newTables.directory : file);
                  if (window.confirm(t(table.state === 'differs' ? 'persist.saveConfirm.differs' : 'persist.saveConfirm.missing', { table: `${table.family} ${table.name}`, file: where }))) {
                    void act('save', table);
                  }
                }}
              >
                {t('persist.save')}
              </button>
            )}
            {table.state === 'differs' && <span className={styles.note}>{t('persist.differsHint', { file: table.file ?? '' })}</span>}
            {table.state === 'missing' && <span className={styles.note}>{t('persist.missingHint')}</span>}
            {table.detail !== undefined && <span className={`${styles.note} mono`}>{table.detail}</span>}
          </li>
        ))}
      </ul>

      {result !== undefined && result.written.length > 0 && <Callout tone="ok" icon={<CheckIcon />} title={t('persist.saved', { files: result.written.join(', ') })} />}
      {result?.problem !== undefined && (
        <Callout tone="warn" icon={<AlertIcon />} title={t('deploy.persisted.problem')} role="alert">
          <pre className="details">{result.problem.detail}</pre>
        </Callout>
      )}
      {error !== undefined && <ErrorCallout error={error} />}
    </section>
  );
}
