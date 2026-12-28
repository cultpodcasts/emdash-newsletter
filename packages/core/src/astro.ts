import { fileURLToPath } from "node:url";

interface SetupHook {
  injectRoute: (route: { pattern: string; entrypoint: string; prerender: boolean }) => void;
}

/**
 * Astro integration mounting the confirmation and result page. Use the same `pagePath` as the
 * plugin. Leave it out to build that page yourself.
 */
export function newsletterPages({ pagePath = "/newsletter" }: { pagePath?: string } = {}) {
  return {
    name: "emdash-newsletter-pages",
    hooks: {
      "astro:config:setup": ({ injectRoute }: SetupHook) => {
        // A file path, not the package specifier: "astro build" leaves an installed package
        // external, so the specifier resolves to itself and Astro's `new URL("file://" + id)`
        // throws "Invalid URL".
        const entrypoint = fileURLToPath(new URL("./page.js", import.meta.url));
        injectRoute({ pattern: pagePath, entrypoint, prerender: false });
      },
    },
  };
}
