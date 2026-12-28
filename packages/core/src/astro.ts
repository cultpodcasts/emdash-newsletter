interface SetupHook {
  injectRoute: (route: { pattern: string; entrypoint: string; prerender: boolean }) => void;
}

/**
 * Astro integration mounting the confirmation and result page. Use the same `pagePath` as the
 * plugin. Leave it out to build that page yourself.
 *
 * `astro build` has failed with "Invalid URL" with this integration; see the README for the page file
 * to use instead.
 */
export function newsletterPages({ pagePath = "/newsletter" }: { pagePath?: string } = {}) {
  return {
    name: "emdash-newsletter-pages",
    hooks: {
      "astro:config:setup": ({ injectRoute }: SetupHook) => {
        injectRoute({ pattern: pagePath, entrypoint: "@cultpodcasts/emdash-newsletter/page", prerender: false });
      },
    },
  };
}
