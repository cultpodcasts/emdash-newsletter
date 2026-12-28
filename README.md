# emdash-newsletter

Newsletter plugin for [EmDash CMS](https://github.com/emdash-cms/emdash), with separate transport packages.

**Status: in development.** The core package stores subscribers and handles signup with email confirmation; see [its README](packages/core/README.md). The transport packages are still empty.

Data is kept through EmDash's plugin storage, so no particular database is assumed.

| Package | Folder | Will hold |
|---------|--------|-----------|
| `@cultpodcasts/emdash-newsletter` | `packages/core` | Plugin: subscribers, signup, unsubscribe, sending, MCP tools, transport interface |
| `@cultpodcasts/emdash-newsletter-ses` | `packages/ses` | Amazon SES transport |
| `@cultpodcasts/emdash-newsletter-postmark` | `packages/postmark` | Postmark transport |
| `@cultpodcasts/emdash-newsletter-resend` | `packages/resend` | Resend transport |

## Develop

Needs Node 22.23.5 or later.

```sh
npm ci
npm test
npm run pack:check
```

## Publish

Packages go to the GitHub Packages npm feed, not npmjs.com.

1. Raise `version` in each package you want to release, and merge to `main`.
2. Publish a GitHub release (or run the **Publish packages** workflow on `main`).

Versions already on the feed are skipped. Each package is rebuilt from a clean `dist/` as it is packed.

Versions must be plain `x.y.z`: prereleases are not supported, and a GitHub pre-release does not publish. The transport packages accept core `>=0.0.1 <0.1.0`; raise that range with each breaking core release.

After the first publish, check that each package's visibility is public on GitHub.

## Install

GitHub's npm registry needs a token even for public packages. In the consuming project's `.npmrc`:

```ini
@cultpodcasts:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Set `NODE_AUTH_TOKEN` in the environment to a token with `read:packages`. In GitHub Actions, give the job `packages: read` and pass `GITHUB_TOKEN`. Never commit a token.

## Contributing

This repo is public: never commit keys, tokens or subscriber data. Released under the [MIT licence](LICENSE).
