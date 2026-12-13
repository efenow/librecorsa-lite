// next/dynamic for the single-file build: React.lazy, everything being in the page already
import React, { lazy, Suspense, type ComponentType } from "react";

export default function dynamic<P extends object>(load: () => Promise<ComponentType<P> | { default: ComponentType<P> }>, _opts?: unknown) {
  const Lazy = lazy(async () => {
    const m = await load();
    return "default" in m ? (m as { default: ComponentType<P> }) : { default: m as ComponentType<P> };
  });
  return function Dynamic(props: P) {
    return (
      <Suspense fallback={null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}
