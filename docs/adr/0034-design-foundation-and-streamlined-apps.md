# 0034 — Design foundation, themes, command bar and streamlined flows

Status: accepted · 2026-12-13

## Context

The three browser apps (office console, technician app, booking and tracking site) each had their own
stylesheet with hard-coded colours, a warm off-white canvas, bordered cards and a top-bar layout. They
worked, but each new screen re-decided colours and spacing, there was no dark mode, and the office ran
on mouse clicks: booking a phone job took a "Price it" click and a slot dropdown, and finding a customer
meant going to the Customers page first.

The owner asked for a more modern, state-of-the-art and streamlined UI across all three apps, and
picked the "Refined LUGSY" direction: sidebar app shell, command bar, light and dark themes, navy and
LUGSY blue, soft shadows instead of hard borders, Inter and Montserrat.

## Decision

1. **One design package, `@lugsy/design`.** `tokens.css` holds every colour, shadow, radius, font and
   motion value for light and dark (`:root[data-theme='dark']`); `base.css` holds the reset, type scale,
   skeleton shimmer and shared keyframes; `theme.ts` resolves and stores the theme. Apps style with
   `var(--token)` only. A hard-coded colour in an app is allowed only where the colour must not change
   with the theme (white text on the navy header, the signature pad, a payment provider's own form).
2. **Themes follow the device by default.** The choice cycles System → Light → Dark, is kept in
   `localStorage` (`lugsy.theme`, inside try/catch) and also sets the `theme-color` meta, so the phone's
   status bar matches. Every text and accent pair meets WCAG AA in both themes (blue on dark is
   `#2a6be0`, 4.9:1 with white).
3. **The LUGSY hexagon is the system's one signature mark.** It marks the current section, progress
   steps, the van on the tracking road, checklist boxes and the booked tick. Everything around it stays
   quiet: no borders where a shadow or a tint will do, sentence-case labels, tabular numbers.
4. **The console is keyboard-first.** The ⌘K / Ctrl K (or `/`) command bar jumps to sections, runs
   actions and finds customers by name, phone or email. `N` books a job, `G` then a letter jumps to a
   section, and shortcuts are ignored while typing or when a dialog is open. Screens are addressable by hash
   (`#jobs/new`, `#customers/<id>`), so every panel can be linked, reloaded and opened from the command bar.
5. **Fewer steps.** A phone booking happens on one screen: pick or add the customer, vehicle, tires, address and
   window, and the price updates itself (debounced quote) in a running summary, with "Book the job" always in
   the footer. Time windows are chips, and past windows are disabled.
6. **Live feel without fake data.** Skeletons replace spinners where the layout is known, panels slide in,
   toasts rise in and away from controls, and all motion is turned off under `prefers-reduced-motion`.
7. **Lists carry what people scan by.** The jobs list returns `customerName`, `city` and `assigneeName`
   with each job (`JobListItem`). The API composes them from booking's `jobListLabels` and core's
   `memberDisplayNames`: two set-based reads per page, through public interfaces, never the street address
   or contact details, and null once a customer is erased. Jobs are grouped by day; on phones, lists become
   stacked rows instead of tables that scroll sideways. Phone numbers read as (813) 555-0142 and dial on tap.
8. **Instant where it is safe.** An action that almost never fails and is easy to put back (dismissing a
   suggestion, closing an exception) changes the screen at once and is put back if the API refuses. An
   action the API may refuse on business rules (assigning, moving, rescheduling) waits for the answer,
   then shows the job the API returned straight away, in the panel and in the list behind it, before the
   refresh. The technician app already works this way through its offline queue.
9. **Layouts by width, not by device.** The console has a full sidebar on desktops, an icon rail from 721 to
   1100px, and a drawer on phones. The drawer behaves like a dialog: focus moves into it, Esc closes it,
   focus returns to the menu button, and while closed it is `visibility: hidden` and out of the tab order.

## Consequences

- New screens get dark mode and the house look for free; a reviewer rejects raw colour values in app styles.
- Fonts are self-hosted through @fontsource; no request goes to a font CDN.
- Bundle cost: console 409 KB (117 KB gzip), technician app 306 KB (94 KB gzip), customer site 263 KB
  (82 KB gzip), within the earlier budgets.
- The design package has no runtime dependencies and sits outside the module boundaries: it is
  presentation only and may be imported by `apps/*` only.
