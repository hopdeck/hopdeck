// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { withElementsCounted, type DeploymentView, type PersistChoices, type PersistPlan, type PersistPlanTable, type TableChange } from '@hopdeck/core';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../../api.ts';
import { Callout } from '../../components/Callout.tsx';
import { ErrorCallout, toErrorInfo, type ErrorInfo } from '../../components/ErrorCallout.tsx';
import { AlertIcon, CheckIcon, InfoIcon } from '../../components/icons.tsx';
import { useI18n } from '../../i18n/I18nProvider.tsx';
import type { MessageKey } from '../../i18n/locales.ts';
import styles from './Deploy.module.css';
import { DiffView } from './DiffView.tsx';
import { NftCode } from '../ruleset/NftCode.tsx';

export interface DeploymentResult {
  /** Whether the ruleset may differ now. */
  changed: boolean;
  /** The last state of the deployment, if planning got that far. */
  view: DeploymentView | undefined;
  /** What went wrong on the way, if anything. */
  error: ErrorInfo | undefined;
}

interface DeploymentDialogProps {
  hostId: string;
  hostName: string;
  /** Opens the dialog and plans these changes; undefined keeps it closed. */
  changes: TableChange[] | undefined;
  /** The history version the changes put back, for the record. */
  restoredFrom?: number | undefined;
  /** A deployment the server planned already, e.g. GeoIP's table; opens the dialog instead of `changes`. */
  prepared?: DeploymentView | undefined;
  /** Shown above the change, e.g. that it would cut hopdeck's own connection. */
  warning?: ReactNode;
  onClose(result: DeploymentResult): void;
}

export const ACTIONS: Record<DeploymentView['tables'][number]['action'], MessageKey> = {
  adopt: 'deploy.action.adopt',
  create: 'deploy.action.create',
  replace: 'deploy.action.replace',
  delete: 'deploy.action.delete',
  elements: 'deploy.action.elements',
};

/** Plan, review, apply, then keep or roll back one change. */
export function DeploymentDialog({ hostId, hostName, changes, restoredFrom, prepared, warning, onClose }: DeploymentDialogProps) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<DeploymentView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo>();
  const [now, setNow] = useState(Date.now());
  // For tables the files cannot take in place: write them whole, or leave the files alone.
  const [choices, setChoices] = useState<PersistChoices>({});

  const open = changes !== undefined || prepared !== undefined;
  const awaiting = view?.state === 'awaiting-confirmation';
  const finished = view !== undefined && ['confirmed', 'rolled-back', 'failed', 'invalid'].includes(view.state);

  async function run(action: () => Promise<{ deployment: DeploymentView }>) {
    setBusy(true);
    setError(undefined);
    try {
      setView((await action()).deployment);
    } catch (caught) {
      setError(toErrorInfo(caught));
    } finally {
      setBusy(false);
    }
  }

  // Open: plan the changes on the host.
  useEffect(() => {
    const element = dialog.current;
    if (element === null) return;
    if (open && !element.open) {
      setView(undefined);
      setError(undefined);
      setChoices({});
      element.showModal();
      if (prepared !== undefined) setView(prepared);
      else void run(() => api.post(`/hosts/${encodeURIComponent(hostId)}/deployments`, { changes, ...(restoredFrom !== undefined && { restoredFrom }) }));
    } else if (!open && element.open) {
      element.close();
    }
    // Planning runs once per opening, with the changes it was opened with.
  }, [open]);

  // While awaiting confirmation: tick the countdown, and after the deadline ask what the host did.
  useEffect(() => {
    if (!awaiting) return;
    // Start from the current time, not the one remembered when the dialog first rendered.
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [awaiting]);
  const remaining = awaiting ? Math.max(0, Math.ceil((Date.parse(view.deadline!) - now) / 1000)) : 0;
  useEffect(() => {
    if (awaiting && remaining === 0 && !busy) {
      const timer = setTimeout(() => void run(() => api.get(`/deployments/${view.id}`)), 2000);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [awaiting, remaining, busy]);

  async function close() {
    if (awaiting) return;
    if (view?.state === 'planned') await api.post(`/deployments/${view.id}/discard`).catch(() => undefined);
    onClose({ changed: finished && view?.state !== 'invalid', view, error });
  }

  const act = (action: 'apply' | 'confirm' | 'rollback') =>
    run(() => api.post(`/deployments/${view!.id}/${action}`, action === 'confirm' ? { persist: choices } : undefined));
  const deciding = view !== undefined && (view.state === 'planned' || awaiting);

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="deploy-title"
      onCancel={(event) => {
        // Esc must not walk away from a change waiting for a decision.
        event.preventDefault();
        void close();
      }}
    >
      <div className={styles.body}>
        <header className={styles.header}>
          <h2 id="deploy-title" className={styles.title}>
            {t('deploy.title')}
          </h2>
          <span className={styles.host}>{hostName}</span>
        </header>
        {restoredFrom !== undefined && <p className={styles.restoring}>{t('deploy.restoring', { version: restoredFrom })}</p>}
        {warning}

        {view === undefined && busy && (
          <p className={styles.progress} role="status">
            <span className="spinner" aria-hidden="true" />
            {t('deploy.preparing')}
          </p>
        )}

        {view !== undefined && (
          <>
            {view.tables.map((table) => (
              <section key={`${table.family} ${table.name}`} className={styles.table}>
                <h3 className={styles.tableTitle}>
                  <span className={styles.action}>{t(ACTIONS[table.action])}</span>
                  <span className="mono">
                    {table.family} {table.name}
                    {table.set !== undefined && ` · ${table.set.kind} ${table.set.name}`}
                  </span>
                </h3>
                <DiffView diff={table.diff} />
                {table.inPlace !== undefined && <InPlace table={table} />}
                {table.action === 'replace' && table.inPlace === undefined && <p className={styles.method}>{t('deploy.wholeTable')}</p>}
                {table.action === 'elements' && (
                  <details className={styles.commands}>
                    <summary>{t('deploy.commands')}</summary>
                    <NftCode text={table.script.trimEnd()} block />
                    <p className={styles.commandsNote}>{t('deploy.commandsRollback')}</p>
                    <NftCode text={table.rollback.trimEnd()} block />
                  </details>
                )}
                {deciding && view.persist?.tables
                  .filter((saved) => saved.family === table.family && saved.name === table.name)
                  .map((saved) => (
                    <Saving
                      key="saving"
                      table={saved}
                      choice={choices[`${saved.family} ${saved.name}`] ?? 'skip'}
                      onChoice={(choice) => setChoices((current) => ({ ...current, [`${saved.family} ${saved.name}`]: choice }))}
                    />
                  ))}
              </section>
            ))}
            {view.countrySets !== undefined && (
              <p className={styles.method}>
                {t('deploy.countrySets', {
                  sets: view.countrySets.sets.map((set) => set.name).join(', '),
                  source: t(`geoip.source.${view.countrySets.source}`),
                  version: view.countrySets.version,
                })}
              </p>
            )}
            {deciding && view.persist?.countrySets !== undefined && <SavingCountrySets plan={view.persist.countrySets} />}
            {deciding && view.persist?.problem !== undefined && (
              <Callout tone="warn" icon={<AlertIcon />} title={t('deploy.saving.unavailable')}>
                <pre className="details">{view.persist.problem.detail}</pre>
              </Callout>
            )}

            {view.state === 'planned' && <p className={styles.valid}>{t('deploy.valid')}</p>}
            {view.state === 'invalid' && (
              <Callout tone="danger" icon={<AlertIcon />} title={t('deploy.invalid')} role="alert">
                <pre className="details">{view.validation.message}</pre>
              </Callout>
            )}

            {view.state === 'planned' && <Safety view={view} />}

            {awaiting && (
              <Callout tone="warn" icon={<InfoIcon />} title={t('deploy.awaiting')} role="status">
                <p className={styles.countdown}>{t('deploy.countdown', { count: remaining })}</p>
                {view.outcome?.reason === 'fresh-connection-failed' && (
                  <>
                    <p>{t('deploy.freshFailedPending')}</p>
                    <pre className="details">{view.outcome.detail}</pre>
                  </>
                )}
              </Callout>
            )}

            {finished && view.state !== 'invalid' && <Outcome view={view} />}
          </>
        )}

        {error !== undefined && <ErrorCallout error={error} />}
      </div>

      <footer className={styles.footer}>
        {view?.state === 'planned' && (
          <>
            <button type="button" className="btn" onClick={() => void close()} disabled={busy}>
              {t('deploy.cancel')}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void act('apply')} disabled={busy}>
              {busy && <span className="spinner" aria-hidden="true" />}
              {t('deploy.apply')}
            </button>
          </>
        )}
        {awaiting && (
          <>
            <button type="button" className="btn btn-danger-solid" onClick={() => void act('rollback')} disabled={busy}>
              {t('deploy.rollback')}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void act('confirm')} disabled={busy || remaining === 0}>
              {busy && <span className="spinner" aria-hidden="true" />}
              {t('deploy.confirm')}
            </button>
          </>
        )}
        {(finished || (view === undefined && !busy)) && (
          <button type="button" className="btn" onClick={() => void close()}>
            {t('common.close')}
          </button>
        )}
      </footer>
    </dialog>
  );
}

function Safety({ view }: { view: DeploymentView }) {
  const { t } = useI18n();
  const { safety } = view;
  const watchdog: MessageKey =
    safety.watchdog === 'systemd' ? 'deploy.safety.systemd' : safety.watchdog === 'detached' ? 'deploy.safety.detached' : 'deploy.safety.unavailable';
  return (
    <section className={styles.safety}>
      <h3 className={styles.safetyTitle}>{t('deploy.safety.title')}</h3>
      <ul className={styles.safetyList}>
        <li className={safety.watchdog === 'unavailable' ? styles.bad : undefined}>{t(watchdog, { seconds: safety.seconds })}</li>
        {safety.freshConnectionCheck && <li>{t('deploy.safety.fresh')}</li>}
        <li>{t('deploy.safety.atomic')}</li>
        {view.manualOverride && <li className={styles.bad}>{t('deploy.overrideNote')}</li>}
        <li className={styles.directory}>{t('deploy.safety.directory', { directory: safety.directory })}</li>
      </ul>
    </section>
  );
}

/** How a table of the change gets into the files loaded at boot; where it cannot in place, the choice. */
function Saving({ table, choice, onChoice }: { table: PersistPlanTable; choice: 'whole' | 'skip'; onChoice(choice: 'whole' | 'skip'): void }) {
  const { t } = useI18n();
  const file = table.file ?? '';
  if (table.notManaged === true) return <p className={styles.method}>{t('deploy.saving.notManaged')}</p>;
  if (table.problem !== undefined) {
    return (
      <Callout tone="warn" icon={<AlertIcon />} title={t('deploy.saving.problem')}>
        <pre className="details">{table.problem.detail}</pre>
      </Callout>
    );
  }
  if (table.choice !== undefined) {
    const differs = table.choice.reason === 'differs';
    return (
      <Callout tone="warn" icon={<AlertIcon />} title={t(differs ? 'deploy.saving.differs' : 'deploy.saving.notInPlace', { file })}>
        {differs ? <p>{t('deploy.saving.differsHint')}</p> : <pre className="details">{table.choice.detail}</pre>}
        {table.choice.differences !== undefined && (
          <details className={styles.commands}>
            <summary>{t('deploy.saving.differences', { file })}</summary>
            <DiffView diff={table.choice.differences} />
          </details>
        )}
        <fieldset className={styles.choices}>
          <legend className="visually-hidden">{t('deploy.saving.choose')}</legend>
          <label className={styles.choice}>
            <input type="radio" checked={choice === 'skip'} onChange={() => onChoice('skip')} />
            {t('deploy.saving.skip', { file })}
          </label>
          <label className={styles.choice}>
            <input type="radio" checked={choice === 'whole'} onChange={() => onChoice('whole')} />
            {t('deploy.saving.whole', { file })}
          </label>
        </fieldset>
        <details className={styles.commands}>
          <summary>{t('deploy.saving.wholeDiff', { file })}</summary>
          <DiffView diff={table.diff} />
        </details>
      </Callout>
    );
  }
  if (table.how === 'none') return null;
  return (
    <>
      <details className={styles.commands}>
        <summary>{t(HOW[table.how], { file })}</summary>
        <DiffView diff={table.diff} />
      </details>
      {table.include !== undefined && (
        <details className={styles.commands}>
          <summary>{t(table.how === 'remove' ? 'deploy.saving.includeRemoved' : 'deploy.saving.include', { file: table.include.file, included: file })}</summary>
          <DiffView diff={table.include.diff} />
        </details>
      )}
    </>
  );
}

/** The file of the networks of the countries that rules name, and its line in the main configuration. */
function SavingCountrySets({ plan }: { plan: NonNullable<PersistPlan['countrySets']> }) {
  const { t } = useI18n();
  const { file, how, include } = plan;
  return (
    <>
      <p className={styles.method}>{t(how === 'write' ? 'deploy.saving.countrySets' : 'deploy.saving.countrySetsRemoved', { file })}</p>
      {include !== undefined && (
        <details className={styles.commands}>
          <summary>{t(how === 'remove' ? 'deploy.saving.includeRemoved' : 'deploy.saving.include', { file: include.file, included: file })}</summary>
          <DiffView diff={include.diff} />
        </details>
      )}
    </>
  );
}

const HOW: Record<Exclude<PersistPlanTable['how'], 'none'>, MessageKey> = {
  'in-place': 'deploy.saving.inPlace',
  whole: 'deploy.saving.wholeWritten',
  'new-file': 'deploy.saving.newFile',
  append: 'deploy.saving.append',
  remove: 'deploy.saving.remove',
};

/** What a kept change left for the next boot. */
function Persisted({ result }: { result: NonNullable<DeploymentView['persisted']> }) {
  const { t } = useI18n();
  const saved = result.written.length > 0 || result.removed.length > 0;
  return (
    <>
      {saved && (
        <Callout tone="ok" icon={<CheckIcon />} title={t('deploy.persisted.title')}>
          <ul className={styles.files}>
            {result.written.map((file) => (
              <li key={file}>{t('deploy.persisted.written', { file })}</li>
            ))}
            {result.removed.map((file) => (
              <li key={file}>{t('deploy.persisted.removed', { file })}</li>
            ))}
          </ul>
          {(result.backups ?? []).length > 0 && <p className={styles.method}>{t('deploy.persisted.backups', { files: result.backups!.join(', ') })}</p>}
        </Callout>
      )}
      {result.skipped.length > 0 && <Callout tone="warn" icon={<AlertIcon />} title={t('deploy.persisted.skipped', { tables: result.skipped.join(', ') })} />}
      {result.notManaged.length > 0 && (
        <Callout tone="warn" icon={<AlertIcon />} title={t('deploy.persisted.notManaged', { tables: result.notManaged.join(', ') })} />
      )}
      {result.problem !== undefined && (
        <Callout tone="warn" icon={<AlertIcon />} title={t('deploy.persisted.problem')} role="alert">
          <pre className="details">{result.problem.detail}</pre>
        </Callout>
      )}
    </>
  );
}

/** A table changed rule by rule: what changes, and the commands that do it. */
function InPlace({ table }: { table: DeploymentView['tables'][number] }) {
  const { t } = useI18n();
  const { added, removed, replaced, countrySets = 0 } = table.inPlace!;
  const changes = [
    ...(added > 0 ? [t('deploy.inPlace.added', { count: added })] : []),
    ...(replaced > 0 ? [t('deploy.inPlace.replaced', { count: replaced })] : []),
    ...(removed > 0 ? [t('deploy.inPlace.removed', { count: removed })] : []),
    ...(countrySets > 0 ? [t('deploy.inPlace.countrySets', { count: countrySets })] : []),
  ];
  if (changes.length === 0) return <p className={styles.method}>{t('deploy.inPlace.nothing')}</p>;
  return (
    <>
      <p className={styles.method}>{t('deploy.inPlace', { changes: changes.join(', ') })}</p>
      <details className={styles.commands}>
        <summary>{t('deploy.commands')}</summary>
        <NftCode text={withElementsCounted(table.script.trimEnd())} block />
      </details>
    </>
  );
}

/** Where the kept change went in the host's history. */
function Recorded({ recorded }: { recorded: NonNullable<DeploymentView['recorded']> }) {
  const { t } = useI18n();
  if (recorded.version !== undefined) return <p className={styles.recorded}>{t('deploy.recorded', { version: recorded.version })}</p>;
  if (recorded.problem === undefined) return null;
  return (
    <Callout tone="warn" icon={<AlertIcon />} title={t('deploy.notRecorded')} role="alert">
      <pre className="details">{recorded.problem.detail}</pre>
    </Callout>
  );
}

function Outcome({ view }: { view: DeploymentView }) {
  const { t } = useI18n();
  if (view.state === 'confirmed') {
    return (
      <>
        <Callout tone="ok" icon={<CheckIcon />} title={t('deploy.confirmed')} />
        {view.persisted !== undefined && <Persisted result={view.persisted} />}
        {view.recorded !== undefined && <Recorded recorded={view.recorded} />}
      </>
    );
  }
  const detail = view.outcome?.detail.trim() ?? '';
  const title: MessageKey =
    view.state === 'failed'
      ? 'deploy.failed'
      : view.outcome?.reason === 'fresh-connection-failed'
        ? 'deploy.rolledBack.fresh'
        : view.outcome?.reason === 'timeout'
          ? 'deploy.rolledBack.timeout'
          : 'deploy.rolledBack.user';
  return (
    <Callout tone={view.state === 'failed' ? 'danger' : 'warn'} icon={<AlertIcon />} title={t(title)} role="alert">
      {detail !== '' && (
        <div>
          <p className="details-label">{t('error.original')}</p>
          <pre className="details">{detail}</pre>
        </div>
      )}
    </Callout>
  );
}
