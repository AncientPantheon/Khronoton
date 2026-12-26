import { describe, it, expect } from "vitest";

/**
 * A deliberately UNMOCKED smoke test against the real, installed
 * `@ouronet/ouronet-core` package — `stoachain.test.ts` mocks
 * `@ouronet/ouronet-core/constants` for every other test in this directory
 * (so the adapter's own wiring is exercised without pulling the real
 * package), which means nothing else in this suite would ever notice if the
 * REAL package's values ever changed.
 *
 * This is the whole of khronoton-core's `@ouronet/ouronet-core` surface
 * (`createStoachainRuntime`'s one `await import("@ouronet/ouronet-core/
 * constants")` call, `src/blockchain/stoachain.ts`) — exactly two constants,
 * read only as a fallback when a caller doesn't supply its own
 * `namespace`/`gasStationAccount` override. Pinning both here, against the
 * real package rather than a mock, turns a future silent value change (e.g.
 * if `@ouronet/ouronet-core` ever renamed the gas-station account) into a
 * loud, immediately-diagnosable test failure instead of a production
 * surprise discovered downstream — per the verification exchange that
 * widened this package's `@ouronet/ouronet-core` peer range to `^4.6.0 ||
 * >=5.4.2` (confirmed byte-identical across both majors as of 4.6.0/5.5.0).
 */
describe("@ouronet/ouronet-core/constants — real package, unmocked", () => {
  it("KADENA_NAMESPACE is still the Ouronet Pact namespace string this package's default config relies on", async () => {
    const { KADENA_NAMESPACE } = await import("@ouronet/ouronet-core/constants");
    expect(KADENA_NAMESPACE).toBe("ouronet-ns");
  });

  it("STOA_AUTONOMIC_OURONETGASSTATION is still the gas-station account string this package's default config relies on", async () => {
    const { STOA_AUTONOMIC_OURONETGASSTATION } = await import("@ouronet/ouronet-core/constants");
    expect(STOA_AUTONOMIC_OURONETGASSTATION).toBe(
      "c:iQQFWj6gWtpGEzhM_O5ekW1QtnQQy55R8BRPGhj_0FU",
    );
  });
});
