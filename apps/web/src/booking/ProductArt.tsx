import { useState } from 'react';

/*
 * Product pictures in the catalog (ADR 0035). A provider's photo when the catalog has one; otherwise, or
 * if the photo fails to load, a drawing made from the product's own facts: a tire's tread from its
 * season, a wheel's finish, spoke count and lug count from its style and the vehicle. The drawings are
 * plainly illustrations (their alt text says so); they never imitate a real brand's design.
 */

type Season = 'all_season' | 'all_weather' | 'summer' | 'winter' | 'all_terrain';

export function TireImage({ imageUrl, season, label, size = 72 }: { imageUrl: string | null; season: string; label: string; size?: number }) {
  return (
    <Photo url={imageUrl} alt={`${label} tire`} size={size}>
      <TireArt season={season as Season} size={size} label={label} />
    </Photo>
  );
}

export function WheelImage({ imageUrl, model, finish, lugs, label, size = 72 }: { imageUrl: string | null; model: string; finish: string; lugs: number; label: string; size?: number }) {
  return (
    <Photo url={imageUrl} alt={`${label} wheel`} size={size}>
      <WheelArt model={model} finish={finish} lugs={lugs} size={size} label={label} />
    </Photo>
  );
}

/** The provider's photo, lazily loaded, falling back to the drawing if it is missing or fails. */
function Photo({ url, alt, size, children }: { url: string | null; alt: string; size: number; children: React.ReactNode }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed) return <>{children}</>;
  return (
    <img
      className="product-photo"
      src={url}
      alt={alt}
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

// Tires -----------------------------------------------------------------------------------------

/** How each season's tread reads from the side: groove count and length, sipes between, and a notched edge for all-terrain. */
const TREAD: Record<Season, { grooves: number; depth: number; sipes: boolean; notched: boolean }> = {
  summer: { grooves: 28, depth: 4, sipes: false, notched: false },
  all_season: { grooves: 36, depth: 5.5, sipes: false, notched: false },
  all_weather: { grooves: 36, depth: 6, sipes: true, notched: false },
  winter: { grooves: 44, depth: 7, sipes: true, notched: false },
  all_terrain: { grooves: 24, depth: 8, sipes: false, notched: true },
};

function TireArt({ season, size, label }: { season: Season; size: number; label: string }) {
  const t = TREAD[season] ?? TREAD.all_season;
  const c = 50;
  const outer = 47;
  const step = 360 / t.grooves;
  const at = Array.from({ length: t.grooves }, (_, i) => i * step);
  const groove = (a: number, from: number, to: number) => {
    const [x1, y1] = polar(c, from, a);
    const [x2, y2] = polar(c, to, a);
    return `M${x1} ${y1}L${x2} ${y2}`;
  };
  return (
    <svg className="product-art" width={size} height={size} viewBox="0 0 100 100" role="img" aria-label={`Illustration of a ${season.replace('_', '-')} tire: ${label}`}>
      {/* Rubber stays dark in both themes: it is the tire's own colour. */}
      <circle cx={c} cy={c} r={outer} fill="#1f2328" />
      {t.notched && (
        <g fill="var(--surface-2)">
          {at.map((a) => <path key={a} d={sector(c, outer - 2.2, outer + 1, a - step * 0.12, a + step * 0.12)} />)}
        </g>
      )}
      <g stroke="#4d545d" strokeWidth={t.notched ? 1.6 : 1.2} strokeLinecap="round">
        {at.map((a) => <path key={a} d={groove(a, outer - t.depth, outer - 0.8)} />)}
      </g>
      {t.sipes && (
        <g stroke="#30353d" strokeWidth="0.6">
          {at.map((a) => <path key={a} d={groove(a + step / 2, outer - t.depth + 1.5, outer - 1.5)} />)}
        </g>
      )}
      <circle cx={c} cy={c} r={outer - t.depth - 1} fill="none" stroke="#2c3138" strokeWidth="1.4" />
      <circle cx={c} cy={c} r={outer - t.depth - 5} fill="none" stroke="#353b43" strokeWidth="0.8" />
      {/* A plain steel-grey wheel centre: the drawing is of the tire, not of any particular wheel. */}
      <circle cx={c} cy={c} r={22} fill="#9aa3ae" />
      <circle cx={c} cy={c} r={19.5} fill="#808994" />
      <circle cx={c} cy={c} r={7} fill="#a9b1bb" />
    </svg>
  );
}

// Wheels ----------------------------------------------------------------------------------------

/** The finish's own colours: a physical property of the wheel, so they do not change with the theme. */
// `window` is what shows between the spokes (the brake disc): light behind dark wheels, dark behind light ones.
const FINISH: Array<{ match: RegExp; face: string; edge: string; window: string }> = [
  { match: /gloss black/i, face: '#15181c', edge: '#4a525c', window: '#8d959f' },
  { match: /matte black/i, face: '#26292e', edge: '#50565d', window: '#8d959f' },
  { match: /graphite|gunmetal|gr[ae]y/i, face: '#454c56', edge: '#6c737d', window: '#a3aab3' },
  { match: /bronze/i, face: '#8a6a3e', edge: '#ab8a5c', window: '#2a2e34' },
  { match: /machined|silver|chrome/i, face: '#c3c9d1', edge: '#e6e9ee', window: '#2a2e34' },
];

/** A stable small number from a name, so the same wheel always draws the same. */
const hash = (s: string) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7);

function WheelArt({ model, finish, lugs, size, label }: { model: string; finish: string; lugs: number; size: number; label: string }) {
  const colours = FINISH.find((f) => f.match.test(finish)) ?? FINISH.at(-1)!;
  const h = hash(model);
  const spokes = [5, 6, 7, 10][h % 4]!;
  const split = h % 3 === 0; // a split-spoke style: each spoke drawn as two
  const c = 50;
  const lugCount = Math.min(8, Math.max(3, lugs));
  return (
    <svg className="product-art" width={size} height={size} viewBox="0 0 100 100" role="img" aria-label={`Illustration of a ${finish.toLowerCase()} wheel: ${label}`}>
      <circle cx={c} cy={c} r={48} fill="#24282e" />
      <circle cx={c} cy={c} r={41} fill={colours.edge} />
      <circle cx={c} cy={c} r={38.5} fill={colours.window} />
      <g fill={colours.face}>
        {Array.from({ length: spokes }, (_, i) => {
          const a = (360 / spokes) * i;
          return split ? (
            <g key={i}>
              <path d={spoke(c, a - 4.5, 3.2)} />
              <path d={spoke(c, a + 4.5, 3.2)} />
            </g>
          ) : (
            <path key={i} d={spoke(c, a, spokes >= 10 ? 3.6 : 5.2)} />
          );
        })}
      </g>
      <circle cx={c} cy={c} r={13} fill={colours.face} stroke={colours.edge} strokeWidth="1" />
      <g fill={colours.window}>
        {Array.from({ length: lugCount }, (_, i) => {
          const [x, y] = polar(c, 8.6, (360 / lugCount) * i + 90 / lugCount);
          return <circle key={i} cx={x} cy={y} r={1.5} />;
        })}
      </g>
      <circle cx={c} cy={c} r={4.2} fill={colours.edge} />
      <circle cx={c} cy={c} r={48} fill="none" stroke="var(--line-2)" strokeWidth="0.8" />
    </svg>
  );
}

// Geometry ----------------------------------------------------------------------------------------

function polar(c: number, r: number, deg: number): [number, number] {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [Math.round((c + r * Math.cos(rad)) * 100) / 100, Math.round((c + r * Math.sin(rad)) * 100) / 100];
}

/** A ring sector from angle a to b (degrees) between radii r1 and r2. */
function sector(c: number, r1: number, r2: number, a: number, b: number): string {
  const [x1, y1] = polar(c, r2, a);
  const [x2, y2] = polar(c, r2, b);
  const [x3, y3] = polar(c, r1, b);
  const [x4, y4] = polar(c, r1, a);
  return `M${x1} ${y1}A${r2} ${r2} 0 0 1 ${x2} ${y2}L${x3} ${y3}A${r1} ${r1} 0 0 0 ${x4} ${y4}Z`;
}

/** A spoke from the hub to the rim, tapering outward a little, centred on angle a. */
function spoke(c: number, a: number, half: number): string {
  const [x1, y1] = polar(c, 12, a - half * 1.4);
  const [x2, y2] = polar(c, 39, a - half);
  const [x3, y3] = polar(c, 39, a + half);
  const [x4, y4] = polar(c, 12, a + half * 1.4);
  return `M${x1} ${y1}L${x2} ${y2}A39 39 0 0 1 ${x3} ${y3}L${x4} ${y4}Z`;
}
