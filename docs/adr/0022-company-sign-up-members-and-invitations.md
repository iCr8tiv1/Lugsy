# 0022. Company sign-up, members and invitations

- Status: accepted
- Date: 2026-12-12

## Context
Until now organizations and memberships were seeded by hand. A solo operator must be able to sign up
and have a working company in one step, invite the people who work with them, and manage what each
person may do, without LUGSY staff in the loop and without anyone being able to give themselves more
access than they were given.

## Decision
- **Sign-up is one call.** `POST /v1/organizations` creates the company and makes the signed-in person
  its owner, in one transaction (`core.create_organization`, a narrow security-definer function, because
  the person belongs to no organization yet). A one-person shop starts on the Solo plan and a fleet on
  the Fleet plan. New companies go to the default cell. The Idempotency-Key makes a retried sign-up
  return the same company. One person can create at most five.
- **Settings.** Owners (`org.manage`) can rename the company and set its time zone. Currency and plan are
  not changeable here: currency because prices are already in it, plan because it will follow billing.
- **Nobody grants more than they hold.** Giving roles, changing someone's roles or status, and withdrawing
  an invitation all require the caller to hold every permission involved: those of the roles being
  given, and those of the roles the member already has. So a manager cannot make anyone an owner, and
  cannot suspend or demote an owner. The rule also covers custom roles when they come.
- **Always an owner.** A database trigger refuses any change that would leave a company without an
  active owner. A per-company lock makes two owners stepping down at once take turns. Nobody can suspend
  or remove themselves.
- **Seats follow the plan.** Active members plus pending invitations may not exceed the plan's seats.
- **Invitations are by email, answered by the verified owner of that address.** An invitation holds the
  address and roles and expires after 14 days. The invited person sees it after signing in. Accepting
  requires two things: the identity provider must say it has verified their email, and the address must
  match their own profile. Any invitation that is missing, expired, already answered or for someone else
  returns the same "not found", so nothing leaks about other people's invitations. A current member who
  accepts keeps their existing roles; anyone else joins with the invited roles.
- **Events** (`organization.created`/`updated`, `member.invited`/`joined`/`updated`,
  `invitation.revoked`/`declined`) carry ids, role keys and which settings changed. They never carry
  email addresses.

## Consequences
A new operator can go from sign-in to a working company, then invite a dispatcher or technician who
joins by signing in with the invited address. Switching companies remains choosing one of the
organizations `/v1/me` lists. `/v1/me` now also returns each company's plan, time zone and currency.

## Not yet, and what to watch
- Invitations are not emailed yet (messaging comes later). The invited person sees the invitation in
  the app after signing in.
- Phone-only accounts cannot accept email invitations. Invitations by phone come with messaging.
- Answered and expired invitations keep the staff email for 90 days of history. A retention sweep for
  them comes with the staff-account deletion flow.
- No plan changes or billing. No custom roles or org units yet: those are plan features, built when an
  enterprise needs them.

## Revisit when
Billing arrives (plan changes and seat purchases), or enterprise SSO and automatic user provisioning
(SCIM) replace invitations for a company.
