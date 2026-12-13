// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import type { GeoHostState, GeoSource, GeoSourceStatus } from '@hopdeck/core';
import { useCallback, useState } from 'react';
import { api } from '../api.ts';
import { toErrorInfo, type ErrorInfo } from '../components/ErrorCallout.tsx';
import type { CountryCounts } from './countries.ts';

/** The countries to choose from in a rule, from the source the host's GeoIP uses. */
export interface GeoDataState {
  /** The source, once it was read from the host. */
  source: GeoSource | undefined;
  /** undefined while nothing was read, or nothing fetched yet. */
  countries: CountryCounts | undefined;
  version: string | undefined;
  busy: 'read' | 'fetch' | undefined;
  error: ErrorInfo | undefined;
  read(): void;
  /** Has the panel fetch the source's data. */
  fetch(): void;
}

/** Read only when asked: most rules name no country. */
export function useGeoData(hostId: string): GeoDataState {
  const [source, setSource] = useState<GeoSource>();
  const [sources, setSources] = useState<GeoSourceStatus[]>();
  const [busy, setBusy] = useState<GeoDataState['busy']>();
  const [error, setError] = useState<ErrorInfo>();

  const run = useCallback(async (what: 'read' | 'fetch', action: () => Promise<void>) => {
    setBusy(what);
    setError(undefined);
    try {
      await action();
    } catch (caught) {
      setError(toErrorInfo(caught));
    } finally {
      setBusy(undefined);
    }
  }, []);

  const status = sources?.find((entry) => entry.source === source);
  return {
    source,
    countries: status?.countries,
    version: status?.version,
    busy,
    error,
    read: () =>
      void run('read', async () => {
        const [state, data] = await Promise.all([
          api.get<GeoHostState>(`/hosts/${encodeURIComponent(hostId)}/geoip`),
          api.get<{ sources: GeoSourceStatus[] }>('/geoip/sources'),
        ]);
        setSource(state.config.source);
        setSources(data.sources);
      }),
    fetch: () => {
      if (source === undefined) return;
      void run('fetch', async () => setSources((await api.post<{ sources: GeoSourceStatus[] }>(`/geoip/sources/${source}/refresh`)).sources));
    },
  };
}
