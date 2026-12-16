/** Benchmark entry point.
 *
 * The isolated local environment owns the comparable Python/TypeScript
 * benchmark harness (`bin/sauce-local bench`) because it manages ports,
 * profiles, warm-up, and artifact storage. This script exists so the
 * root package has a stable bench command without duplicating that
 * harness in the application repository.
 */

console.log(
  "Wrapper bench: bin/sauce-local bench --profile typescript-stub. " +
    "Extended parity bench (ABBA Python vs TypeScript): npm run bench:extended",
);
