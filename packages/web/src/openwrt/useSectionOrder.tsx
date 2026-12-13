// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { movedSections, typeOrder } from '@hopdeck/core';
import { ArrowDownIcon, ArrowUpIcon } from '../components/icons.tsx';
import { useRowDrag } from '../components/useRowDrag.tsx';
import { useI18n } from '../i18n/I18nProvider.tsx';
import type { UciFirewallState } from './useUciFirewall.ts';

/**
 * Rows of the sections of one type in the order fw4 follows them, which is
 * UCI's: dragged by their handle, or moved with the arrows, into another.
 * `names` are the sections in the order shown.
 */
export function useSectionOrder(state: UciFirewallState, type: string, names: readonly string[]) {
  const { t } = useI18n();
  // A dragged section is marked as changed, not the ones it passed.
  const moved = movedSections(state.base?.sections.filter((section) => section.type === type).map((section) => section.name) ?? [], names);

  /** Puts the section at `from` at `to`, once it left its place. */
  const move = (from: number, to: number) => {
    const order = [...names];
    const [section] = order.splice(from, 1);
    order.splice(to, 0, section!);
    state.change([typeOrder(state.preview!, type, order)]);
  };
  const drag = useRowDrag(move);

  return {
    moved,
    ...drag,
    arrows: (index: number) => (
      <>
        <button type="button" className="btn btn-ghost btn-sm btn-icon" title={t('editor.up')} aria-label={t('editor.up')} disabled={index === 0} onClick={() => move(index, index - 1)}>
          <ArrowUpIcon />
        </button>
        <button type="button" className="btn btn-ghost btn-sm btn-icon" title={t('editor.down')} aria-label={t('editor.down')} disabled={index === names.length - 1} onClick={() => move(index, index + 1)}>
          <ArrowDownIcon />
        </button>
      </>
    ),
  };
}
