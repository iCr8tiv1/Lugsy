import type { SVGProps } from 'react';

/* Simple line icons drawn for LUGSY (24px grid, 2px stroke). */
const base = (p: SVGProps<SVGSVGElement>) => ({ width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, ...p });

export const Check = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M5 12.5 10 17l9-10" /></svg>;
export const Back = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M15 5 8 12l7 7" /></svg>;
export const Chevron = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="m9 5 7 7-7 7" /></svg>;
export const Camera = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>;
export const Pen = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="m13 7 4 4" /></svg>;
export const Gauge = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M4 16a8 8 0 1 1 16 0" /><path d="m12 16 4-5" /></svg>;
export const Pin = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M12 21s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12z" /><circle cx="12" cy="9" r="2.5" /></svg>;
export const Phone = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" /></svg>;
export const Car = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M5 16V11l2-5h10l2 5v5" /><path d="M3 16h18v3h-3v-3M6 16v3H3" /><circle cx="7.5" cy="13" r=".5" /><circle cx="16.5" cy="13" r=".5" /></svg>;
export const Tire = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4" /><path d="M12 3v5M12 16v5M3 12h5M16 12h5" /></svg>;
export const Cloud = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M7 18a4 4 0 0 1-.5-8A6 6 0 0 1 18 9a4.5 4.5 0 0 1-1 9z" /></svg>;
export const CloudOff = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M3 3l18 18" /><path d="M9 6.3A6 6 0 0 1 18 9a4.5 4.5 0 0 1 2.3 7.7M17 18H7a4 4 0 0 1-1.3-7.8" /></svg>;
export const Clock = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
export const User = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>;
export const Alert = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M12 3 2 20h20z" /><path d="M12 10v4M12 17v.5" /></svg>;
export const Nav = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="m3 11 18-8-8 18-2-8z" /></svg>;

export const Mark = (p: SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 64 64" aria-hidden {...p}>
    <path d="M32 3 57 17.5v29L32 61 7 46.5v-29z" fill="#0750C6" />
    <path d="M25 19h7v20h13v6H25z" fill="#fff" />
  </svg>
);
