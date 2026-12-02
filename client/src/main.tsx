import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
// Styles are compiled ahead of time by client/build.mjs (Tailwind CLI
// over src/theme.css, with the map control CSS appended) and linked from
// index.html — they are not bundled through the JS entry here.
// Side-effect: registers window.HatchMaps (Meta maps control) used by the
// venue map picker and event maps. Loaded from the artifact's own copy.
import "./assets/hatch-maps.js";

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// One plain React Query client for the whole app (the Muse build used
// the SDK's shared client). Keep BOTH the `hatch-space-root` class AND
// the `data-hatch-space-root` attribute on the outer div: the app's CSS
// and layout conventions were built around that wrapper.
const queryClient = new QueryClient();

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <App />
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
