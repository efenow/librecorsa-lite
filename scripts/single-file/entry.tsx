// The single-file build's page (scripts/single-file/build.mjs): what src/app/layout.tsx and src/app/play/page.tsx
// render, without Next.js, once the page's archive of files is unpacked (boot.js)
import React from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "@/i18n/I18nProvider";
import { TrackGate } from "@/components/TrackGate";
import { AccountDialogs } from "@/components/account/AccountDialogs";
import { NoBrowserTranslate } from "@/components/NoBrowserTranslate";

declare global {
  interface Window {
    __lcAssetsReady: Promise<void>;
  }
}

void window.__lcAssetsReady.then(() => {
  createRoot(document.getElementById("lc-root")!).render(
    <I18nProvider>
      <main translate="no" className="h-dvh w-screen overflow-hidden bg-lc-void">
        <NoBrowserTranslate />
        <TrackGate />
        <AccountDialogs />
      </main>
    </I18nProvider>,
  );
});
