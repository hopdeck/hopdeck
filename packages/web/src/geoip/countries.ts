// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

/** The country's name in the panel's language, or its code where the browser has none. */
export function countryName(locale: string, cc: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(cc) ?? cc;
  } catch {
    return cc;
  }
}

/** Ranges each country has in a source's data, IPv4 and IPv6. */
export type CountryCounts = Record<string, { v4: number; v6: number }>;
