// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { useState, type DragEvent } from 'react';
import { useI18n } from '../i18n/I18nProvider.tsx';
import styles from './RowDrag.module.css';

/** Where a row dragged from `from` ends up when dropped before or after the one at `over`, once it left its place. */
export function dropIndex(from: number, over: number, after: boolean): number {
  // Its own row, upper half or lower, is no move.
  if (over === from) return from;
  const at = over > from ? over - 1 : over;
  return after ? at + 1 : at;
}

/**
 * Rows of a table dragged into another order by a handle. `onMove` gets where
 * a row was and where it goes; a drop in its own place is none. Beside it,
 * give buttons that move a row: a drag is for a mouse only.
 */
export function useRowDrag(onMove: (from: number, to: number) => void) {
  const { t } = useI18n();
  const [dragged, setDragged] = useState<number>();
  const [over, setOver] = useState<{ index: number; after: boolean }>();
  const end = () => {
    setDragged(undefined);
    setOver(undefined);
  };

  return {
    /** The classes of the row at `index` while a drag goes on. */
    rowClass: (index: number) => [dragged === index ? styles.dragging : '', over?.index === index ? (over.after ? styles.dropAfter : styles.dropBefore) : ''].filter(Boolean).join(' '),
    /** What the row at `index` does with one dragged over it; rows of other tables are none of its business. */
    rowEvents: (index: number) => ({
      onDragOver: (event: DragEvent<HTMLTableRowElement>) => {
        if (dragged === undefined) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        const after = event.clientY > box.top + box.height / 2;
        setOver((current) => (current?.index === index && current.after === after ? current : { index, after }));
      },
      onDragLeave: () => setOver((current) => (current?.index === index ? undefined : current)),
      onDrop: (event: DragEvent<HTMLTableRowElement>) => {
        if (dragged === undefined) return;
        event.preventDefault();
        const to = over === undefined ? dragged : dropIndex(dragged, over.index, over.after);
        if (to !== dragged) onMove(dragged, to);
        end();
      },
    }),
    handle: (index: number) => (
      <span
        className={styles.handle}
        draggable
        title={t('common.drag')}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = 'move';
          // Firefox starts a drag only with some data.
          event.dataTransfer.setData('text/plain', String(index + 1));
          const row = event.currentTarget.closest('tr');
          if (row !== null) event.dataTransfer.setDragImage(row, 12, row.offsetHeight / 2);
          setDragged(index);
        }}
        onDragEnd={end}
      >
        ⠿
      </span>
    ),
  };
}
