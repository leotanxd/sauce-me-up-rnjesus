/** Benchmark entry point.
 *
 * The isolated local environment owns the benchmark harness
 * (`bin/sauce-local bench`) because it manages ports,
 * profiles, warm-up, and artifact storage. This script exists so the
 * root package has a stable bench command without duplicating that
 * harness in the application repository.
 */

console.log(
  "Wrapper bench: bin/sauce-local bench --profile typescript-stub. " +
    "Extended bench (TypeScript stub; --compare vs a saved baseline artifact): npm run bench:extended",
);
