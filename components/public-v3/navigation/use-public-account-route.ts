"use client";

import { useEffect, useState } from "react";

/** The public site and the parcel/customer dashboard share the same host-only
 * session. Read its role through the anonymous-safe, first-party session projection instead of
 * pretending an authenticated person needs to sign in again.
 */
export function publicAccountRoute(role: unknown): string {
  switch (role) {
    case "CUSTOMER": return "/account";
    case "STORE": return "/store";
    case "DRIVER": return "/driver";
    case "ADMIN":
    case "SUPER_ADMIN": return "/admin";
    case "PROMOTER": return "/promoter";
    default: return "/login";
  }
}

export function accountLabelForRoute(href: string): string {
  switch (href) {
    case "/account?from=navigation": return "Account";
    case "/account": return "My account";
    case "/store": return "Store workspace";
    case "/driver": return "Driver portal";
    case "/admin": return "Admin console";
    case "/promoter": return "Promoter portal";
    default: return "Sign in";
  }
}

export function usePublicAccountRoute(): string {
  const [href, setHref] = useState("/account?from=navigation");

  useEffect(() => {
    let active = true;
    let request = 0;
    const refresh = async () => {
      const current = ++request;
      try {
        const response = await fetch("/api/public/account-navigation", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!response.ok) return;
        const session = await response.json() as { role?: unknown } | null;
        if (active && current === request && session && "role" in session) {
          setHref(publicAccountRoute(session.role));
        }
      } catch {
        // Only a successful anonymous response establishes sign-out.
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("kt-auth-changed", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      window.removeEventListener("kt-auth-changed", refresh);
    };
  }, []);

  return href;
}
