import { describe, expect, it } from 'vitest';
import { STANDARD_ROLES } from '@lugsy/core';
import { decideTransition, nextStatuses, type TransitionRule } from '../src/domain/transitions';

// The lifecycle as migration 0001 seeds it (jobs.transitions); the database suite checks they agree.
const rules: TransitionRule[] = [
  { from: 'booked', to: 'tires_ordered', permission: 'supply.order' },
  { from: 'booked', to: 'assigned', permission: 'jobs.assign' },
  { from: 'assigned', to: 'en_route', permission: 'jobs.work' },
  { from: 'en_route', to: 'on_site', permission: 'jobs.work' },
  { from: 'on_site', to: 'installed', permission: 'jobs.work' },
  { from: 'installed', to: 'paid', permission: 'money.capture' },
  { from: 'assigned', to: 'on_hold', permission: 'jobs.manage' },
  { from: 'assigned', to: 'cancelled', permission: 'jobs.manage' },
];
const perms = (role: string) => new Set<string>(STANDARD_ROLES.find((r) => r.key === role)?.permissions ?? []);

describe('job transitions', () => {
  it('lets the assigned technician do field work, and only them', () => {
    expect(decideTransition({ from: 'assigned', to: 'en_route', rules, permissions: perms('technician'), isAssignee: true })).toEqual({ ok: true, permission: 'jobs.work' });
    expect(decideTransition({ from: 'assigned', to: 'en_route', rules, permissions: perms('technician'), isAssignee: false })).toEqual({ ok: false, reason: 'not_assignee' });
    expect(decideTransition({ from: 'assigned', to: 'en_route', rules, permissions: perms('manager'), isAssignee: false }).ok).toBe(true);
  });

  it('names the permission a move needs when the caller lacks it', () => {
    expect(decideTransition({ from: 'assigned', to: 'cancelled', rules, permissions: perms('technician'), isAssignee: true })).toEqual({
      ok: false, reason: 'permission_denied', permission: 'jobs.manage',
    });
  });

  it('refuses moves the lifecycle does not have, and reserves paid and assigned', () => {
    expect(decideTransition({ from: 'booked', to: 'installed', rules, permissions: perms('owner'), isAssignee: true })).toEqual({ ok: false, reason: 'not_allowed' });
    expect(decideTransition({ from: 'installed', to: 'paid', rules, permissions: perms('owner'), isAssignee: true })).toMatchObject({ ok: false, reason: 'reserved' });
    expect(decideTransition({ from: 'booked', to: 'assigned', rules, permissions: perms('owner'), isAssignee: true })).toMatchObject({ ok: false, reason: 'reserved' });
  });

  it('lists only the moves this caller can make', () => {
    expect(nextStatuses({ from: 'assigned', rules, permissions: perms('technician'), isAssignee: true })).toEqual(['en_route']);
    expect(nextStatuses({ from: 'assigned', rules, permissions: perms('technician'), isAssignee: false })).toEqual([]);
    expect(nextStatuses({ from: 'assigned', rules, permissions: perms('dispatcher'), isAssignee: false })).toEqual(['on_hold', 'cancelled']);
    expect(nextStatuses({ from: 'installed', rules, permissions: perms('owner'), isAssignee: false })).toEqual([]);
  });
});
