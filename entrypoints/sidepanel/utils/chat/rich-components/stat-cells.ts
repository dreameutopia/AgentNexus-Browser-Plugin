import type { RichCell } from './envelope';

const TREND_COLUMN = /变化|环比|同比|涨跌|增幅|趋势|trend|delta|change/i;
const NOTE_COLUMN = /说明|备注|注释|note|remark|desc/i;
const SIGNED_VALUE = /^[+-]\s*(?:\d|\.\d)/;

export function statFields(columns: readonly string[], row: readonly RichCell[]) {
  const extras = row.slice(2);
  let trendIndex = columns.slice(2).findIndex(column => TREND_COLUMN.test(column));
  if (trendIndex < 0) {
    trendIndex = extras.findIndex((value, index) =>
      typeof value === 'string' && !NOTE_COLUMN.test(columns[index + 2] ?? '') && SIGNED_VALUE.test(value.trim()));
  }
  const trendCell = extras[trendIndex];
  const signed = typeof trendCell === 'number' && trendCell !== 0
    ? `${trendCell > 0 ? '+' : ''}${trendCell}`
    : typeof trendCell === 'string' ? trendCell.trim() : '';
  const trend = SIGNED_VALUE.test(signed)
    ? { direction: signed.startsWith('-') ? 'down' : 'up', text: signed }
    : null;
  const notes = extras.flatMap((value, index) => {
    if (value === null) return [];
    const text = String(value).trim();
    return text && !(index === trendIndex && (trend || /^[-–—]$/.test(text))) ? [text] : [];
  });
  return { trend, note: notes.join(' · ') };
}
