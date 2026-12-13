import type { SVGProps } from 'react';

/* The console's icons: one 24px grid, 1.75 stroke, round joins, drawn for LUGSY's own screens. */

type P = SVGProps<SVGSVGElement>;
const base = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;

export const IconToday = (p: P) => <svg {...base} {...p}><rect x="3.5" y="4.5" width="17" height="16" rx="3" /><path d="M3.5 9.5h17M8 3v3M16 3v3" /><circle cx="12" cy="15" r="1.6" fill="currentColor" stroke="none" /></svg>;
export const IconJobs = (p: P) => <svg {...base} {...p}><path d="M8 5.5h11M8 12h11M8 18.5h11" /><path d="M4 5.5h.01M4 12h.01M4 18.5h.01" strokeWidth={2.6} /></svg>;
export const IconCustomers = (p: P) => <svg {...base} {...p}><circle cx="9" cy="8.5" r="3.5" /><path d="M2.5 19.5c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5" /><path d="M16 5.2a3.4 3.4 0 0 1 0 6.6M18.5 14.8c1.5.7 2.6 2.2 3 4.7" /></svg>;
export const IconTeam = (p: P) => <svg {...base} {...p}><path d="M12 3.5 19.5 7v5c0 4.2-3.1 7.6-7.5 8.5C7.6 19.6 4.5 16.2 4.5 12V7z" /><path d="m9 12 2 2 4-4" /></svg>;
export const IconVan = (p: P) => <svg {...base} {...p}><path d="M2.5 16.5V7.5a2 2 0 0 1 2-2h9v11" /><path d="M13.5 9.5h4l3.5 4v3h-1.5" /><circle cx="7" cy="17" r="2" /><circle cx="17" cy="17" r="2" /><path d="M9 17h6" /></svg>;
export const IconTire = (p: P) => <svg {...base} {...p}><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="3.5" /><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3M6 6l2.1 2.1M15.9 15.9 18 18M18 6l-2.1 2.1M8.1 15.9 6 18" /></svg>;
export const IconPrices = (p: P) => <svg {...base} {...p}><path d="M3.5 12.6V4.5a1 1 0 0 1 1-1h8.1l8 8a1.5 1.5 0 0 1 0 2.1l-7 7a1.5 1.5 0 0 1-2.1 0z" /><circle cx="8.5" cy="8.5" r="1.6" /></svg>;
export const IconSettings = (p: P) => <svg {...base} {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z" /></svg>;
export const IconSearch = (p: P) => <svg {...base} {...p}><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></svg>;
export const IconPlus = (p: P) => <svg {...base} {...p}><path d="M12 5v14M5 12h14" /></svg>;
export const IconSun = (p: P) => <svg {...base} {...p}><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4" /></svg>;
export const IconMoon = (p: P) => <svg {...base} {...p}><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></svg>;
export const IconAuto = (p: P) => <svg {...base} {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17z" fill="currentColor" stroke="none" /></svg>;
export const IconMenu = (p: P) => <svg {...base} {...p}><path d="M4 7h16M4 12h16M4 17h16" /></svg>;
export const IconClose = (p: P) => <svg {...base} {...p}><path d="M6 6l12 12M18 6 6 18" /></svg>;
export const IconOut = (p: P) => <svg {...base} {...p}><path d="M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3M10 16.5 14.5 12 10 7.5M14.5 12H4" /></svg>;
export const IconChevron = (p: P) => <svg {...base} {...p}><path d="m9 6 6 6-6 6" /></svg>;
export const IconAssist = (p: P) => <svg {...base} {...p}><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /></svg>;
export const IconKeyboard = (p: P) => <svg {...base} {...p}><rect x="2.5" y="6" width="19" height="12" rx="2.5" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" /></svg>;

/** The LUGSY mark: a lug nut, which is also the shape of every status marker (ADR 0034). */
export const Mark = ({ size = 28 }: { size?: number }) => (
  <svg width={size} height={size * 0.93} viewBox="-2 -2 32 29.1" aria-hidden="true">
    <polygon points="0,12.56 8.2,0 20,0 28,12.56 20,25.1 8.2,25.1" fill="#0750C6" stroke="#0750C6" strokeWidth="3" strokeLinejoin="round" />
    <polygon points="8.3,7.4 12.6,4.86 12.6,15.5 22.2,15.5 19.6,19.6 8.3,19.6" fill="#FFFFFF" />
  </svg>
);

/** A small hexagon used as a status marker (active section, route stop, step). */
export const Hex = ({ size = 10, className }: { size?: number; className?: string }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 10 10" aria-hidden="true"><polygon points="2.5,0.7 7.5,0.7 10,5 7.5,9.3 2.5,9.3 0,5" fill="currentColor" /></svg>
);
