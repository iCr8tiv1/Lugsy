import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Customer } from '@lugsy/contracts';
import { IconChevron, IconCustomers, IconSearch } from './icons';
import { phoneText, useConsole } from './ui';

/*
 * The command bar (ADR 0034). ⌘K, Ctrl+K or "/" opens it from anywhere: type to jump to a section,
 * run an action, or find a customer by name, email or phone. Arrow keys move, Enter runs, Escape
 * closes. Everything it offers is also reachable with the mouse; it is a shortcut, not the only way.
 */

export interface Command {
  id: string;
  label: string;
  group: 'Go to' | 'Actions' | 'Customers' | 'Appearance';
  icon?: ReactNode;
  hint?: string | undefined;
  keywords?: string;
  run: () => void;
}

/** Commands matching what was typed: every word must start a word of the label or its keywords. */
export function matchCommands(commands: Command[], query: string): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return commands;
  return commands.filter((c) => {
    const hay = `${c.label} ${c.keywords ?? ''}`.toLowerCase().split(/[\s/,-]+/);
    return words.every((w) => hay.some((h) => h.startsWith(w)));
  });
}

export function CommandBar({ commands, onClose, onCustomer }: { commands: Command[]; onClose: () => void; onCustomer: (c: Customer) => void }) {
  const { client, can } = useConsole();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(document.activeElement);

  useEffect(() => {
    input.current?.focus();
    const back = opener.current;
    return () => (back instanceof HTMLElement ? back.focus() : undefined);
  }, []);

  // Customers come from the API as people type, a moment after they stop.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3 || !can('customers.read')) return setCustomers([]);
    let live = true;
    const t = setTimeout(() => {
      client.call('listCustomers', { query: { search: q, limit: 6 } }).then((r) => live && setCustomers(r.items.filter((c) => !c.erasedAt)), () => live && setCustomers([]));
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query, client, can]);

  const shown = useMemo(() => {
    const found = matchCommands(commands, query);
    const people: Command[] = customers.map((c) => ({ id: `c-${c.id}`, label: c.name, group: 'Customers', hint: c.phone ? phoneText(c.phone) : (c.email ?? undefined), icon: <IconCustomers />, run: () => onCustomer(c) }));
    return [...found, ...people];
  }, [commands, query, customers, onCustomer]);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  let last: string | null = null;
  return (
    <div className="cmd-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cmd" role="dialog" aria-modal="true" aria-label="Command bar">
        <div className="cmd-input">
          <IconSearch />
          <input
            ref={input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to, do, or find a customer…"
            aria-label="Search commands and customers"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmd-list"
            aria-activedescendant={shown[active] ? `cmd-${shown[active]!.id}` : undefined}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, shown.length - 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
              else if (e.key === 'Enter') { e.preventDefault(); run(shown[active]); }
              else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="cmd-list" id="cmd-list" role="listbox" ref={list} aria-label="Results">
          {shown.length === 0 && <p className="cmd-empty">{query.trim().length < 3 && can('customers.read') ? 'Type 3 letters to search customers.' : 'Nothing matches.'}</p>}
          {shown.map((c, i) => {
            const heading = c.group !== last ? <div className="cmd-group" role="presentation" key={`g-${c.group}`}>{c.group}</div> : null;
            last = c.group;
            return (
              <div key={c.id}>
                {heading}
                <div
                  id={`cmd-${c.id}`}
                  data-i={i}
                  role="option"
                  aria-selected={i === active}
                  className={`cmd-item${i === active ? ' on' : ''}`}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => run(c)}
                >
                  <span className="cmd-icon">{c.icon}</span>
                  <span className="cmd-label">{c.label}</span>
                  {c.hint && <span className="cmd-hint">{c.hint}</span>}
                  {i === active && <IconChevron className="cmd-go" />}
                </div>
              </div>
            );
          })}
        </div>
        <div className="cmd-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>G</kbd> then a letter jumps to a section</span></div>
      </div>
    </div>
  );
}

/** Two-key shortcuts like G then J, and single keys like N. Ignored while typing in a field. */
export function useShortcuts(map: { single: Record<string, () => void>; afterG: Record<string, () => void>; onOpenBar: () => void }) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    let gAt = 0;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        ref.current.onOpenBar();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return;
      if (document.querySelector('[role="dialog"]')) return;
      const k = e.key.toLowerCase();
      if (k === '/') { e.preventDefault(); ref.current.onOpenBar(); return; }
      if (Date.now() - gAt < 1200 && ref.current.afterG[k]) { e.preventDefault(); gAt = 0; ref.current.afterG[k]!(); return; }
      if (k === 'g') { gAt = Date.now(); return; }
      if (ref.current.single[k]) { e.preventDefault(); ref.current.single[k]!(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
