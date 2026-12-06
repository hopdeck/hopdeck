// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { GEOIP_CT_STATES, geoProblems, type GeoIpConfig, type GeoPolicy, type GeoProblem } from '@hopdeck/core';
import { useMemo, useState } from 'react';
import { useI18n } from '../i18n/I18nProvider.tsx';
import type { MessageKey } from '../i18n/locales.ts';
import { Field } from '../firewall/edit/fields.tsx';
import editor from '../firewall/edit/Editor.module.css';
import { fieldErrors, FormDialog } from '../openwrt/FormDialog.tsx';
import styles from './GeoIp.module.css';

interface GeoPolicyDialogProps {
  policy: GeoPolicy;
  isNew: boolean;
  opening: number;
  /** Ranges each country has in the chosen data, IPv4 and IPv6; undefined while there is no data. */
  countries: Record<string, { v4: number; v6: number }> | undefined;
  /** On OpenWrt, the firewall's zones to pick from, in place of interfaces and connection states. */
  zones?: string[] | undefined;
  onSave(policy: GeoPolicy): void;
  onClose(): void;
}

export function geoProblemText(t: ReturnType<typeof useI18n>['t'], problem: GeoProblem): string {
  return t(`geoip.problem.${problem.code}` as MessageKey, { value: problem.value ?? '' });
}

/** The country's name in the panel's language, or its code where the browser has none. */
export function countryName(locale: string, cc: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(cc) ?? cc;
  } catch {
    return cc;
  }
}

/** A GeoIP policy: which countries, blocked or the only ones let in, for which traffic. */
export function GeoPolicyDialog({ policy, isNew, opening, countries, zones, onSave, onClose }: GeoPolicyDialogProps) {
  const { t, locale } = useI18n();
  const [form, setForm] = useState<GeoPolicy>(policy);
  const [ports, setPorts] = useState(policy.ports?.ports ?? '');
  const [interfaces, setInterfaces] = useState(policy.interfaces.join(', '));
  const [search, setSearch] = useState('');
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [revealed, setRevealed] = useState(false);
  const full: GeoPolicy = {
    ...form,
    interfaces: interfaces.split(/[\s,]+/).filter((name) => name !== ''),
    ...(form.ports !== undefined && { ports: { ...form.ports, ports } }),
  };
  const config: GeoIpConfig = { version: 1, source: 'rir', policies: [full], exceptions: [], refresh: 'manual' };
  const problems = geoProblems(config, countries === undefined ? undefined : new Set(Object.keys(countries)));
  const { errorOf, invalid } = fieldErrors(problems, (problem) => geoProblemText(t, problem), touched, revealed);
  const edit = (field: string, next: Partial<GeoPolicy>) => {
    setTouched((current) => new Set([...current, field]));
    setForm((current) => ({ ...current, ...next }));
  };
  const toggle = <T,>(list: readonly T[], item: T) => (list.includes(item) ? list.filter((other) => other !== item) : [...list, item]);

  const listed = useMemo(() => {
    const codes = Object.keys(countries ?? {});
    const query = search.trim().toLowerCase();
    return codes
      .map((cc) => ({ cc, name: countryName(locale, cc) }))
      .filter(({ cc, name }) => query === '' || cc.toLowerCase().includes(query) || name.toLowerCase().includes(query))
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  }, [countries, search, locale]);
  const number = new Intl.NumberFormat(locale);

  return (
    <FormDialog
      open
      opening={opening}
      title={isNew ? t('geoip.policy.new') : t('geoip.policy.edit', { name: policy.name || policy.id })}
      note={t('geoip.policy.later')}
      saveLabel={t('geoip.policy.save')}
      onClose={onClose}
      onSave={() => {
        if (problems.length > 0) {
          setRevealed(true);
          return;
        }
        onSave(full);
        onClose();
      }}
    >
      <Field label={t('geoip.policy.name')} error={errorOf('name')}>
        <input className="input" value={form.name} maxLength={64} autoFocus placeholder={t('geoip.policy.namePlaceholder')} onChange={(event) => edit('name', { name: event.target.value })} />
      </Field>
      <label className={editor.option}>
        <input type="checkbox" checked={form.enabled} onChange={(event) => edit('enabled', { enabled: event.target.checked })} />
        {t('geoip.policy.enabled')}
      </label>
      <Field label={t('geoip.policy.kind')}>
        <select className="select" value={form.kind} onChange={(event) => edit('kind', { kind: event.target.value as GeoPolicy['kind'] })}>
          <option value="block">{t('geoip.kind.block')}</option>
          <option value="allow">{t('geoip.kind.allow')}</option>
        </select>
      </Field>

      <Field label={t('geoip.policy.countries')} group error={errorOf('countries')}>
        {countries === undefined ? (
          <span className={editor.note}>{t('geoip.policy.noData')}</span>
        ) : (
          <span className={styles.picker}>
            <span className={styles.chosen}>
              {form.countries.length === 0 && <span className={editor.note}>{t('geoip.policy.noCountries')}</span>}
              {form.countries.map((cc) => (
                <button key={cc} type="button" className={styles.chip} title={t('geoip.policy.removeCountry')} onClick={() => edit('countries', { countries: form.countries.filter((other) => other !== cc) })}>
                  {cc} · {countryName(locale, cc)} ×
                </button>
              ))}
            </span>
            <input className="input" type="search" value={search} placeholder={t('geoip.policy.search')} aria-label={t('geoip.policy.search')} onChange={(event) => setSearch(event.target.value)} />
            <span className={styles.countryList}>
              {listed.map(({ cc, name }) => (
                <label key={cc} className={styles.country}>
                  <input type="checkbox" checked={form.countries.includes(cc)} onChange={() => edit('countries', { countries: toggle(form.countries, cc) })} />
                  <span className="mono">{cc}</span> {name}
                  <span className={styles.ranges}>{t('geoip.policy.ranges', { v4: number.format(countries[cc]!.v4), v6: number.format(countries[cc]!.v6) })}</span>
                </label>
              ))}
            </span>
          </span>
        )}
      </Field>

      <h3 className={styles.section}>{t('geoip.policy.traffic')}</h3>
      <Field label={t('geoip.policy.hooks')} group error={errorOf('hooks')}>
        <span className={editor.checks}>
          {(['input', 'forward'] as const).map((hook) => (
            <label key={hook} className={editor.check}>
              <input type="checkbox" checked={form.hooks.includes(hook)} onChange={() => edit('hooks', { hooks: toggle(form.hooks, hook) })} />
              {t(`geoip.hook.${hook}`)}
            </label>
          ))}
        </span>
      </Field>
      <label className={editor.option}>
        <input
          type="checkbox"
          checked={form.ports !== undefined}
          onChange={(event) => {
            const { ports: _ports, ...rest } = form;
            setTouched((current) => new Set([...current, 'ports']));
            setForm(event.target.checked ? { ...rest, ports: { protocols: ['tcp'], ports } } : rest);
          }}
        />
        {t('geoip.policy.onlyPorts')}
      </label>
      {form.ports !== undefined && (
        <>
          <Field label={t('geoip.policy.protocols')} group error={errorOf('protocols')}>
            <span className={editor.checks}>
              {(['tcp', 'udp'] as const).map((protocol) => (
                <label key={protocol} className={editor.check}>
                  <input type="checkbox" checked={form.ports!.protocols.includes(protocol)} onChange={() => edit('protocols', { ports: { ...form.ports!, protocols: toggle(form.ports!.protocols, protocol) } })} />
                  {protocol.toUpperCase()}
                </label>
              ))}
            </span>
          </Field>
          <Field label={t('geoip.policy.ports')} error={errorOf('ports')}>
            <input className="input mono" value={ports} placeholder="22, 8443, 1000-2000" aria-invalid={invalid('ports')}
              onChange={(event) => {
                setTouched((current) => new Set([...current, 'ports']));
                setPorts(event.target.value);
              }} />
          </Field>
        </>
      )}
      {zones !== undefined ? (
        <>
          <Field label={t('geoip.policy.zones')} group error={errorOf('zones')}>
            <span className={editor.checks}>
              {[...new Set([...zones, ...(form.zones ?? [])])].map((zone) => (
                <label key={zone} className={editor.check}>
                  <input type="checkbox" checked={(form.zones ?? []).includes(zone)} onChange={() => edit('zones', { zones: toggle(form.zones ?? [], zone) })} />
                  <span className="mono">{zone}</span>
                </label>
              ))}
            </span>
          </Field>
          <p className={editor.note}>{t((form.zones ?? []).length === 0 ? 'geoip.policy.zonesNone' : 'geoip.policy.zonesHint')}</p>
        </>
      ) : (
      <>
      <Field label={t('geoip.policy.interfaces')} error={errorOf('interfaces')}>
        <input className="input mono" value={interfaces} placeholder={t('geoip.policy.anyInterface')} aria-invalid={invalid('interfaces')}
          onChange={(event) => {
            setTouched((current) => new Set([...current, 'interfaces']));
            setInterfaces(event.target.value);
          }} />
      </Field>
      <Field label={t('geoip.policy.states')} group error={errorOf('ctStates')}>
        <span className={editor.checks}>
          {GEOIP_CT_STATES.map((state) => (
            <label key={state} className={editor.check}>
              <input type="checkbox" checked={form.ctStates.includes(state)} onChange={() => edit('ctStates', { ctStates: toggle(form.ctStates, state) })} />
              {state}
            </label>
          ))}
        </span>
      </Field>
      <p className={editor.note}>{t(form.ctStates.length === 0 ? 'geoip.policy.statesAll' : 'geoip.policy.statesHint')}</p>
      </>
      )}
    </FormDialog>
  );
}
