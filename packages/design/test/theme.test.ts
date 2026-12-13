import { describe, expect, it } from 'vitest';
import { nextChoice, resolveTheme } from '../src/theme';

describe('the theme switch', () => {
  it('follows the device until a person pins a theme', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
  it('cycles light, dark, then back to the device', () => {
    expect([nextChoice('system'), nextChoice('light'), nextChoice('dark')]).toEqual(['light', 'dark', 'system']);
  });
});
