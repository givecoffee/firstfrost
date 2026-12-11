# ADR-004: Styling with Tailwind v4 on tokens, CSS Modules later

Status: Accepted · 2026-12-03 · Amended 2026-12-09 (sequencing note)

## Decision

- Tailwind v4, with its theme reading CSS custom-property tokens from `tokens.css`.
- Headless primitives for behavior (React Aria Components, per ADR-007).
- Utility classes only inside shared UI components, never in feature or screen code.
- In v0.5, migrate to CSS Modules + modern CSS with FirstFrost's own design system, one component at a time.

## Amendment 2026-12-09: sequencing for Week 02

The `w02-auth` slice (AD371 Week 02, Auth + RBAC) ships with **plain CSS** (`apps/web/src/styles/tokens.css` + `app.css`) and a **small hand-written router** (`apps/web/src/router.tsx`).

Why: Week 02 is graded on authentication, authorization and the security audit, not on UI. Moving to Tailwind v4 and TanStack Router (ADR-007) the night before recording would change every screen and add dependencies without improving anything being graded. The tokens file already exists, so Tailwind can read it later without restyling from scratch.

This decision itself doesn't change: the plain CSS is a temporary state.

Follow-up (open as a GitHub issue):

- Move `apps/web` to Tailwind v4 reading `tokens.css`, and to TanStack Router, per ADR-004 and ADR-007. Keep utilities inside shared components only.
