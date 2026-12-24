# Releasing

1. Add a `## X.Y.Z` section to `CHANGELOG.md`; it becomes the release notes.
2. Raise the version in three places: `npm version X.Y.Z --no-git-tag-version` in `mcp/` (package and
   lockfile), `VERSION` in `mcp/src/version.ts` and `from:` in the README's install section.
3. Commit, then tag: `git tag -a vX.Y.Z -m "axbridge X.Y.Z" && git push origin vX.Y.Z`.
4. The Release workflow checks that tag, versions and changelog match, tests, publishes `axbridge-mcp` to npm through trusted publishing
   (GitHub OIDC, no token) and creates the GitHub release. The Swift package is the tag.

Trusted publishing was set up once with
`npm trust github axbridge-mcp --file release.yml --repo jx-grxf/axbridge --allow-publish`.
