// Standalone replacements for the small UI helpers the client imported
// from `@hatch/space-sdk/client` in the Muse test build.

/**
 * A fixed strip across the very top of the screen painted with the page
 * background, so content scrolling under the phone's status bar / notch
 * area stays readable — the same job SafeAreaTopScrim did in the SDK.
 */
export function SafeAreaTopScrim({
  backgroundColor = "var(--bg)",
}: {
  backgroundColor?: string;
}) {
  return (
    <div
      aria-hidden="true"
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        height: "env(safe-area-inset-top, 0px)",
        background: backgroundColor,
        zIndex: 80,
        pointerEvents: "none",
      }}
    />
  );
}
