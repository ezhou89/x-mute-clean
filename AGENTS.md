# AGENTS.md

- Do not preserve backward compatibility. Remove obsolete paths instead of adding compatibility layers, fallbacks, or migrations.
- Choose the simplest implementation that fully meets the current requirements. Avoid speculative abstractions, configuration, and indirection.
- Grow the system in layers. Start from the smallest version that works end to end, and add each new capability on top of a product that already works. Never trade a working product for unfinished complexity.
- Keep components modular and concerns clearly separated.
- Prefer established, well-maintained libraries when they reduce overall complexity or improve reliability. Do not reimplement common functionality without a clear reason.
- Lean on the dependencies already in the project before writing your own implementation or adding packages. Do not assume a library lacks a capability without checking its documentation and types.
- Make architectural decisions for the long term. Do not accept a stopgap that only works for now and is meant to be replaced later.

## Code quality

Run `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` before opening a PR. Each rule below names what enforces it; a rule with no enforcer is a judgment call for review.

| Rule | Enforced by |
| --- | --- |
| Type every response from an untyped API (`v2.get<T>`); no `any` flowing into app code | eslint `@typescript-eslint/no-unsafe-*` (`strictTypeChecked`) |
| No deprecated library APIs (e.g. `z.ZodIssueCode`) | eslint `@typescript-eslint/no-deprecated` |
| No fallback (`?? []`) where the type already guarantees a value | eslint `@typescript-eslint/no-unnecessary-condition` |
| No unused exports, exported types, files, or dependencies | knip (in `npm run lint`) |
| No stale `eslint-disable` comments | eslint `reportUnusedDisableDirectives: 'error'` |
| Tests type-check, not just `src` | `npm run typecheck` (`tsconfig.check.json`) |
| The build succeeds and ships `dist/store/schema.sql` | CI `npm run build` step |
| Commands that act on X open the store and client through `withAuthorizedStore()` (only `setup` builds its own client) | eslint `no-restricted-syntax` on `createClient(` in `src/**` |
| Delete uncalled class methods; knip does not check class members | review (no tool) |
| Use the named constant (`PRICES`/`costOf`, `DEFAULT_*`) instead of repeating its value | review (no tool) |
