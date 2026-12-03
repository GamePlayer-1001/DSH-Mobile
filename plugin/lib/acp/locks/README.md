# Adapter lockfiles (T-88)

One `<name>@<version>.package-lock.json` per adapter in `ADAPTERS` (`lib/acp/install.js`). The installer copies it next to
a generated `package.json` and runs `npm ci --omit=optional --ignore-scripts`, so every transitive dependency is fixed by
version and integrity hash.

To bump an adapter: change the version in `install.js`, then in an empty folder write the same `package.json` that
`scratchPackageJson()` returns, run `npm i --package-lock-only --omit=optional --ignore-scripts`, copy the resulting
`package-lock.json` here under the new name, delete the old lock, and run `test/acp/` first. `test/acp-discovery.test.mjs`
fails if a lock is missing, out of step with `ADAPTERS`, or has an entry without an integrity hash.
