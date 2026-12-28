# emdash-newsletter

Newsletter plugin for [EmDash CMS](https://github.com/emdash-cms/emdash), with separate email transport packages.

**Status: scaffold.** There are no features yet: each package holds only a placeholder. Nothing has been published.

| Package | Folder | Planned contents |
|---------|--------|-----------|
| `@cultpodcasts/emdash-newsletter` | `packages/core` | Plugin: subscribers, signup, unsubscribe, sending, MCP tools, email transport interface |
| `@cultpodcasts/emdash-newsletter-ses` | `packages/ses` | Amazon SES email transport |
| `@cultpodcasts/emdash-newsletter-postmark` | `packages/postmark` | Postmark email transport |
| `@cultpodcasts/emdash-newsletter-resend` | `packages/resend` | Resend email transport |

## Develop

Needs Node 22.23.5 or later.

```sh
npm ci
npm test
npm run pack:check
```

## Publish

Packages go to the GitHub Packages npm feed, not npmjs.com. The publish workflow has not run yet.

1. Raise `version` in each package you want to release, and merge to `main`.
2. Publish a GitHub release (or run the **Publish packages** workflow on `main`).

Versions already on the feed are skipped. `npm run publish:github`, which the workflow runs, rebuilds every package from a clean `dist/` first.

Versions must be plain `x.y.z`: prereleases are not supported, and a GitHub pre-release does not publish. The transport packages accept core `>=0.0.1 <0.1.0`; raise that range with each breaking core release.

After the first publish, check that each package's visibility is public on GitHub.

## Install

There is nothing to install yet, and these steps have not been tried. GitHub's npm registry needs a token even for public packages. In the consuming project's `.npmrc`:

```ini
@cultpodcasts:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Set `NODE_AUTH_TOKEN` in the environment to a personal access token (classic) with `read:packages`. In GitHub Actions, give the job `packages: read` and pass `GITHUB_TOKEN`. Never commit a token.

## Contributing

This repo is public: never commit keys, tokens or subscriber data. Released under the [MIT licence](LICENSE).
