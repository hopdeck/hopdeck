// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { useMemo, useState } from 'react';
import editor from '../firewall/edit/Editor.module.css';
import { useI18n } from '../i18n/I18nProvider.tsx';
import { countryName, type CountryCounts } from './countries.ts';
import styles from './GeoIp.module.css';

/** The countries chosen, each a button that takes it out. */
export function CountryChips({ chosen, onChange }: { chosen: readonly string[]; onChange(chosen: string[]): void }) {
  const { t, locale } = useI18n();
  return (
    <span className={styles.chosen}>
      {chosen.length === 0 && <span className={editor.note}>{t('geoip.policy.noCountries')}</span>}
      {chosen.map((cc) => (
        <button key={cc} type="button" className={styles.chip} title={t('geoip.policy.removeCountry')} onClick={() => onChange(chosen.filter((other) => other !== cc))}>
          {cc} · {countryName(locale, cc)} ×
        </button>
      ))}
    </span>
  );
}

interface CountryListProps {
  countries: CountryCounts;
  chosen: readonly string[];
  /** How many may be chosen at most. */
  max?: number;
  onChange(chosen: string[]): void;
}

/** Every country of the data to tick, with how many ranges it has, searched by name or code. */
export function CountryList({ countries, chosen, max, onChange }: CountryListProps) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState('');
  const listed = useMemo(() => {
    const query = search.trim().toLowerCase();
    return Object.keys(countries)
      .map((cc) => ({ cc, name: countryName(locale, cc) }))
      .filter(({ cc, name }) => query === '' || cc.toLowerCase().includes(query) || name.toLowerCase().includes(query))
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  }, [countries, search, locale]);
  const number = new Intl.NumberFormat(locale);
  const full = max !== undefined && chosen.length >= max;
  return (
    <>
      <input className="input" type="search" value={search} placeholder={t('geoip.policy.search')} aria-label={t('geoip.policy.search')} onChange={(event) => setSearch(event.target.value)} />
      <span className={styles.countryList}>
        {listed.map(({ cc, name }) => {
          const checked = chosen.includes(cc);
          return (
            <label key={cc} className={styles.country}>
              <input type="checkbox" checked={checked} disabled={full && !checked} onChange={() => onChange(checked ? chosen.filter((other) => other !== cc) : [...chosen, cc])} />
              <span className="mono">{cc}</span> {name}
              <span className={styles.ranges}>{t('geoip.policy.ranges', { v4: number.format(countries[cc]!.v4), v6: number.format(countries[cc]!.v6) })}</span>
            </label>
          );
        })}
      </span>
      {full && <span className={editor.note}>{t('rule.countries.max', { max })}</span>}
    </>
  );
}
