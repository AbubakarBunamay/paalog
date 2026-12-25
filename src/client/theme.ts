export type Theme = 'dark' | 'light';
const KEY = 'paalog-theme';

export function currentTheme(): Theme {
  const saved = localStorage.getItem(KEY);
  if (saved === 'dark' || saved === 'light') return saved;
  return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function applyTheme(theme?: Theme): void {
  if (theme) localStorage.setItem(KEY, theme);
  document.documentElement.dataset.theme = theme ?? currentTheme();
}
