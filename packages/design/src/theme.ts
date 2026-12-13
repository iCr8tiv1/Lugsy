/*
 * The theme switch (ADR 0034). By default a page follows the device's light or dark setting, live.
 * A person can pin light or dark; the choice is kept per browser. The resolved theme is written to
 * <html data-theme>, which tokens.css reads, and to the browser's theme-color so the phone's status
 * bar matches.
 */

export type ThemeChoice = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

const KEY = 'lugsy.theme';
const BAR: Record<Theme, string> = { light: '#112842', dark: '#0a1424' };

function stored(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

const media = () => (typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null);

/** Light or dark, as the choice and the device's setting say. */
export function resolveTheme(choice: ThemeChoice, deviceDark: boolean): Theme {
  return choice === 'system' ? (deviceDark ? 'dark' : 'light') : choice;
}

function apply(choice: ThemeChoice): Theme {
  const theme = resolveTheme(choice, media()?.matches ?? false);
  document.documentElement.dataset.theme = theme;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = BAR[theme];
  return theme;
}

const listeners = new Set<(theme: Theme, choice: ThemeChoice) => void>();
let choice: ThemeChoice = 'system';

/** Call once at startup, before the first render, so the page never flashes the wrong theme. */
export function initTheme(): Theme {
  choice = stored();
  const theme = apply(choice);
  media()?.addEventListener('change', () => {
    if (choice === 'system') {
      const t = apply(choice);
      listeners.forEach((f) => f(t, choice));
    }
  });
  return theme;
}

export function themeChoice(): ThemeChoice {
  return choice;
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function setThemeChoice(next: ThemeChoice): Theme {
  choice = next;
  try {
    if (next === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    /* private mode: the choice lasts for this visit */
  }
  const theme = apply(next);
  listeners.forEach((f) => f(theme, next));
  return theme;
}

/** Light, dark, then back to following the device. */
export const nextChoice = (c: ThemeChoice): ThemeChoice => (c === 'system' ? 'light' : c === 'light' ? 'dark' : 'system');

export function onThemeChange(f: (theme: Theme, choice: ThemeChoice) => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}
