# ADR-008: Signup says when an email is already registered

Status: Accepted · Closes #37

## Context

The audit of the accounts release found that `POST /api/auth/register` answers 409 "An account with that email already exists." for a taken email and 201 for a new one, so anyone can check whether an email has a FirstFrost account. Login does not leak this: a wrong password and an unknown email get the same 401.

The usual fix is to make signup always answer the same way and send an email ("if this address is new, confirm it; if not, here's how to log in"). FirstFrost has no outbound email yet.

## Decision

Keep the explicit 409 for now and treat it as an accepted, bounded risk:

- Without email, a uniform answer would leave a returning user stuck: signup "succeeds", login fails, and nothing tells them why.
- What leaks is only that an address uses a garden app. There's no payment or health data behind it.
- Signup is already limited to 10 attempts per hour per client IP, so bulk checking is slow.
- Login, the endpoint attackers actually target, stays generic.

## Revisit when

Outbound email exists (verification or password reset). Then switch signup to the uniform answer plus an email, and add a test that a taken and a new email get identical responses.

## Consequences

- The audit finding is closed with a reason instead of left open.
- The rate limit is per API process. With more than one API replica (ADR-009), each replica counts separately, so the real limit is 10 × replicas. A shared store (Valkey, ADR-013) fixes that.
