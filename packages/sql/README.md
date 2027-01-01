# @cultpodcasts/emdash-newsletter-sql

Keeps the subscriber list of [`@cultpodcasts/emdash-newsletter`](https://github.com/cultpodcasts/emdash-newsletter#readme) in a Turso/libSQL or Postgres database instead of the site's own.

Also keeps its [record for restores](https://github.com/cultpodcasts/emdash-newsletter#record-for-restores), in a Turso/libSQL, Postgres or Cloudflare D1 database of its own.

**In development, and tried only against local SQLite and a Postgres server in CI: never a Turso account, a hosted Postgres or Hyperdrive.**

Setup and its limits are under [External subscriber database](https://github.com/cultpodcasts/emdash-newsletter#external-subscriber-database) in the repository README.
