// next/link for the single-file build: there is one page, so /play links stay on it (their query is the start's
// options) and every other page of the site opens on librecorsa.org in a new tab
import React, { forwardRef, type AnchorHTMLAttributes } from "react";

type Props = AnchorHTMLAttributes<HTMLAnchorElement> & { href: string | { pathname?: string }; prefetch?: unknown; replace?: unknown; scroll?: unknown };

export function offlineHref(href: string): { href: string; external: boolean } {
  if (/^[a-z]+:/i.test(href) || href.startsWith("#")) return { href, external: /^https?:/i.test(href) };
  if (href === "/play" || href.startsWith("/play?") || href.startsWith("/play#")) return { href: href.slice("/play".length) || "?", external: false };
  return { href: "https://librecorsa.org" + href, external: true };
}

const Link = forwardRef<HTMLAnchorElement, Props>(function Link({ href, prefetch: _p, replace: _r, scroll: _s, ...rest }, ref) {
  const raw = typeof href === "string" ? href : ((href as { pathname?: string }).pathname ?? "/");
  const { href: to, external } = offlineHref(raw);
  return <a ref={ref} href={to} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})} {...rest} />;
});

export default Link;
