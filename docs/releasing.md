# Releasing

Pushing a version tag such as `v0.4.0` runs `.github/workflows/release.yml`, which publishes
the package to npm and the server to the MCP Registry. No tokens are stored anywhere:

- npm accepts the publish through
  [trusted publishing](https://docs.npmjs.com/trusted-publishers/) and adds a provenance
  statement that links the package to the commit and workflow run that built it.
- `mcp-publisher` logs in with the workflow's GitHub OIDC identity, which owns the
  `io.github.erenemrearik` namespace. See
  [the registry's guide](https://modelcontextprotocol.io/registry/github-actions).

## One-time setup on npm

Do this on the day of the first release from the workflow: npm drops a trusted publisher
that has not published within 2 days of being added.

1. On npmjs.com, open the `iphone-relay-mcp` package, then **Settings** → **Trusted
   publishing** → **GitHub Actions**.
2. Fill in:
   - Organization or user: `erenemrearik`
   - Repository: `iphone-relay-mcp`
   - Workflow filename: `release.yml`
   - Environment name: leave empty
   - Allowed actions: allow `npm publish`
3. After the first release from the workflow succeeds, set **Settings** → **Publishing
   access** to "Require two-factor authentication and disallow tokens", so a leaked token
   cannot publish.

The MCP Registry needs no setup.

## Each release

1. In one PR, bump the version in `package.json` and `package-lock.json`
   (`npm version <x.y.z> --no-git-tag-version`) and in both places in `server.json`
   (`version` and `packages[0].version`). Merge it.
2. Tag the merge commit and push the tag:

   ```bash
   git switch main && git pull
   git tag -a v0.4.0 -m "v0.4.0"
   git push origin v0.4.0
   ```

3. Watch the Release run in the Actions tab. Before publishing anything it checks that the
   tag is on `main` and matches every version field.
4. Write the GitHub release for the tag. Releases are immutable once published, so check the
   notes before you publish them.

## When a run fails

- Before "Publish to npm": nothing was published. Fix the cause, delete the tag
  (`git push origin :refs/tags/v0.4.0` and `git tag -d v0.4.0`) and tag again.
- After "Publish to npm": re-run the failed job. The npm step sees the version is already
  published and skips it, then the registry steps run again.
- If GitHub Actions is down, publish by hand from a clean checkout of the tag:
  `npm login`, `npm publish`, `mcp-publisher login github`, `mcp-publisher publish`.
