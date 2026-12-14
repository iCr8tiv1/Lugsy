import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { TireImage, WheelImage } from '../src/booking/ProductArt';

/* Catalog pictures (ADR 0035): the provider's photo when there is one, a labelled drawing otherwise. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
const render = (node: React.ReactNode) => {
  host = document.createElement('div');
  document.body.append(host);
  act(() => createRoot(host).render(node));
  return host;
};
afterEach(() => host.remove());

describe('catalog pictures', () => {
  it('shows the provider photo, lazily, without sending the page address', () => {
    const img = render(<TireImage imageUrl="https://img.example.test/t.jpg" season="all_season" label="Tirely Touring" />).querySelector('img')!;
    expect([img.getAttribute('src'), img.getAttribute('alt'), img.getAttribute('loading'), img.getAttribute('referrerpolicy')]).toEqual([
      'https://img.example.test/t.jpg', 'Tirely Touring tire', 'lazy', 'no-referrer',
    ]);
  });

  it('draws the product when there is no photo, or the photo fails to load, and says it is an illustration', () => {
    const none = render(<WheelImage imageUrl={null} model="Apex" finish="Gloss black" lugs={5} label="Northline Apex" />);
    expect(none.querySelector('svg')?.getAttribute('aria-label')).toBe('Illustration of a gloss black wheel: Northline Apex');
    expect(none.querySelectorAll('svg circle[r="1.5"]')).toHaveLength(5); // one lug hole per stud

    const broken = render(<TireImage imageUrl="https://img.example.test/missing.jpg" season="winter" label="Snowmark" />);
    act(() => broken.querySelector('img')!.dispatchEvent(new Event('error')));
    expect(broken.querySelector('img')).toBeNull();
    expect(broken.querySelector('svg')?.getAttribute('aria-label')).toBe('Illustration of a winter tire: Snowmark');
  });

  it('draws the same wheel the same way every time', () => {
    const a = render(<WheelImage imageUrl={null} model="Summit" finish="Bronze" lugs={6} label="A" />).innerHTML;
    const b = render(<WheelImage imageUrl={null} model="Summit" finish="Bronze" lugs={6} label="A" />).innerHTML;
    expect(a).toBe(b);
  });
});
