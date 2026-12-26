/** Numbers in words, the same in the dashboard and in reports. */
export const NONE = '–';

export function duration(ms: number | null | undefined): string {
  if (ms == null) return NONE;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return h ? `${h} h ${m} min` : `${m} min ${s} s`;
}

export function count(value: number | null | undefined): string {
  if (value == null) return NONE;
  if (value < 10_000) return value.toLocaleString('en-US');
  if (value < 999_500) return `${(value / 1000).toFixed(value < 99_950 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

/** Counts on a chart axis, where the ticks are round. */
export const countTick = (value: number) => count(value).replace(/\.0(?=[kM])/, '');

export function bytes(value: number | null | undefined): string {
  if (value == null) return NONE;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

export function money(micros: number | null | undefined): string {
  if (micros == null) return NONE;
  const dollars = micros / 1_000_000;
  if (dollars === 0) return '$0.00';
  if (dollars < 0.0001) return '<$0.0001';
  return `$${dollars.toFixed(dollars < 0.1 ? 4 : 2)}`;
}

/** Money on a chart axis, where the ticks are round. */
export function moneyTick(micros: number): string {
  const dollars = Number((micros / 1_000_000).toPrecision(6));
  if (Number.isInteger(dollars)) return `$${dollars}`;
  return Number.isInteger(Number((dollars * 100).toPrecision(6)))
    ? `$${dollars.toFixed(2)}`
    : `$${dollars}`;
}

/** A part of a whole. Something tiny never reads as nothing, nor almost everything as all. */
export function share(part: number, whole: number): string {
  if (!whole || !part) return '0%';
  const percent = (part / whole) * 100;
  if (percent < 1) return '<1%';
  return percent > 99 && percent < 100 ? '>99%' : `${Math.round(percent)}%`;
}

export const times = (ratio: number) =>
  `${ratio.toFixed(ratio < 9.95 ? 1 : 0).replace(/\.0$/, '')}×`;

/** How far a ratio is from the same, never calling a small remainder nothing. */
export const percentOff = (ratio: number) => {
  const percent = Math.round(Math.abs(ratio - 1) * 100);
  return percent === 100 && ratio > 0 && ratio < 1 ? 'over 99%' : `${percent}%`;
};

/** How the second value differs from the first. */
export function change(a: number | null | undefined, b: number | null | undefined): string {
  if (a == null || b == null) return NONE;
  if (a === b) return 'Same';
  if (a === 0) return 'Up from 0';
  if (b === 0) return 'Down to 0';
  const ratio = b / a;
  if (ratio >= 2) return times(ratio);
  const percent = percentOff(ratio);
  if (percent === '0%') return 'About the same';
  return percent.startsWith('over') ? 'Over 99% less' : `${ratio > 1 ? '+' : '−'}${percent}`;
}

export const plural = (value: number, one: string, many = `${one}s`) =>
  `${value.toLocaleString('en-US')} ${value === 1 ? one : many}`;
