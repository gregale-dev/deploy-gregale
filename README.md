<p align="center">
  <a href="https://gregale.dev"><img src="https://raw.githubusercontent.com/gregale-dev/deploy-gregale/main/assets/gregale-logo.png" alt="Gregale" width="96" height="96"></a>
</p>

# Deploy to Gregale

Deploy an app to [Gregale](https://gregale.dev) from a GitHub Actions
workflow. The Action sends the workflow's commit to Gregale, waits until the
deployment is live, and reports the result as a check on the commit.

Gregale is a backend cloud for APIs, jobs, Postgres and MCP servers. You
deploy an existing app without rewriting it. Each app runs in its own
Firecracker microVM and scales to zero when idle.

New to Gregale? Create an account at [gregale.dev](https://gregale.dev) and see
[plans and limits](https://gregale.dev/pricing).

## Usage

1. Connect the repository to your app once, from the repository's folder on
   your machine ([CLI docs](https://gregale.dev/docs/cli)):

   ```bash
   gregale github connect
   ```

   ```bash
   gregale github setup my-api --repo OWNER/NAME
   ```

   `github setup` binds the repository to the app and makes GitHub Actions
   the owner of production deploys, so a push is not deployed twice. It also
   writes `.github/workflows/gregale.yml`, which runs the same deploy scripts
   from Gregale's main repository. Keep that file, or use the workflow below
   instead.

2. Add `.github/workflows/deploy.yml`:

   ```yaml
   name: Deploy

   on:
     push:
       branches: [main]

   concurrency:
     group: gregale-${{ github.repository }}-my-api-production
     cancel-in-progress: false

   jobs:
     deploy:
       runs-on: ubuntu-latest
       permissions:
         contents: read
         id-token: write # GitHub OIDC: no stored secret
         checks: write # optional: publishes a "Gregale deployment" check
       steps:
         - uses: gregale-dev/deploy-gregale@v1
           with:
             app: my-api
   ```

Every push to `main` now deploys `my-api`. There is no checkout step: Gregale
fetches the commit from GitHub itself and builds it.

More workflows: [deploy after tests with a canary rollout](./examples/deploy-after-tests.yml).

### With an API key instead of OIDC

Create a deploy key, save it as the `GREGALE_TOKEN` repository secret
([API keys and scopes](https://gregale.dev/docs/api-keys)), and pass it in:

```bash
gregale key create ci-deploy --scopes deploy:write
```

```yaml
      - uses: gregale-dev/deploy-gregale@v1
        with:
          app: my-api
          api-key: ${{ secrets.GREGALE_TOKEN }}
```

## Inputs

| Input | Description | Default |
|---|---|---|
| `app` | App slug to deploy. Required. | |
| `api-key` | Gregale API key. Omit to exchange GitHub OIDC for a five-minute deploy token. | |
| `oidc-audience` | Audience requested from GitHub and sent to Gregale's OIDC exchange. Another value needs an account trust policy that names it. | `gregale` |
| `api-base` | Gregale API base URL. | `https://api.gregale.dev` |
| `repo` | `OWNER/NAME` of the source repository. | the workflow's repository |
| `ref` | Branch, tag, or 40-character SHA to deploy. | the workflow's commit |
| `environment` | Registered Gregale project environment to deploy into. Omit for the app's default scope. | |
| `format` | Source format. Only `tarball` is supported. | `tarball` |
| `wait` | `true` blocks until the deployment is live or fails. `false` queues it and returns. | `true` |
| `wait-timeout` | Maximum seconds to wait when `wait` is `true`. | `1200` |
| `rollout` | `standard`, or `safe` for a health-gated canary. Available on every plan. | `standard` |
| `reason` | Free-text deploy reason, up to 280 characters, recorded on the deployment. | |
| `tag` | Annotation tag: `incident_recovery`, `hotfix`, `scheduled_maintenance`, `compliance_hold`, or `partner_request`. | |
| `deployed-by` | Operator label recorded on the deployment. | the GitHub actor |
| `pr-number` | Pull request number recorded on the deployment. | the current pull request |
| `cli-version` | Gregale CLI version to run, or `latest`. | the release in [`UPSTREAM`](./UPSTREAM) |

## Outputs

| Output | Description |
|---|---|
| `deployment-id` | The new deployment id (a UUID). |
| `app-slug` | Echo of the `app` input. |
| `status` | `live` when waiting succeeds, `queued` when `wait` is `false`, `skipped` for a superseded push, otherwise `failed`, `cancelled`, `superseded` or `timeout`. |
| `rollout` | Selected rollout mode: `standard` or `safe`. |
| `url` | URL of the deployment record on the Gregale API. |
| `check-run-id` | Id of the GitHub Check Run for the deployment. Empty without `checks: write`. |
| `cli-version` | Version of the Gregale CLI that ran the deployment. |

## What it does

- **Reports a check.** With `checks: write`, the Action creates a
  **Gregale deployment** Check Run that links to the deployment record and
  ends with the deployment's result. With `wait: "false"` it creates a
  **Gregale deployment queued** check instead; that one only confirms the
  deployment was accepted, so do not use it as a release gate. Publishing the
  check is best-effort: a missing permission never blocks the deployment.
- **Skips a superseded push.** On a branch push, the Action compares the
  commit with the branch head before it deploys. An old run or a rerun of an
  old commit exits with `status=skipped`. Gregale checks the head again after
  the build, so a branch that moved in the meantime fails with
  `source_ref_stale` and cannot replace the live deployment. Passing your own
  `ref` turns these checks off, which keeps deliberate rollbacks possible.
- **Deploys release tags safely.** On a `v*` tag push, only a new, unforced
  SemVer tag is deployed. Moved, deleted and invalid tags exit with
  `status=skipped`. The deployment uses the event's commit, not the tag name.
- **Rolls out with a canary on request.** `rollout: "safe"` submits a
  health-gated canary. With `wait: "true"` the Action waits for readiness and
  then for the rollout to finish.
- **Leaves the CLI on the path.** Later steps in the same job can call
  `gregale` directly, for example to verify the release.

## The Action or the GitHub App?

Gregale's GitHub App can deploy every push to the production branch with no
workflow file, and it creates a preview for each pull request. Use this Action
when the deploy should be a job in your own pipeline: after your tests, behind
a GitHub Environment approval, or on a release tag. Pull-request previews stay
with the App in both cases.

## CLI version

The Action installs the Gregale CLI with
[`gregale-dev/setup-gregale`](https://github.com/gregale-dev/setup-gregale),
which verifies the download against the release's checksums. By default it
installs the release named in [`UPSTREAM`](./UPSTREAM), the one the deploy
scripts were tested with. Set `cli-version: latest` to follow new releases, or
name another release tag.

## Security

- GitHub OIDC is the default. Grant `id-token: write` and the Action
  exchanges the job's token for a five-minute Gregale deploy token. Long
  waits renew it between polls.
- Under the trust policy Gregale creates for a connected repository, that
  token can deploy only the app the Action names, and that app must be bound
  to the repository.
- The API key or token is passed to the CLI through the environment. It is
  never written to an Action output or an error annotation, and error
  annotations are redacted for `gh*_` tokens and `Bearer` values as a second
  line of defence.
- No personal access token is needed. Gregale fetches the source through its
  own GitHub App installation.
- `@v1` is a moving tag. For an immutable reference, pin the commit SHA of a
  release.

## Failure modes

| Response | What it means | What to do |
|---|---|---|
| `404 github_install_not_found` | The account has no GitHub App installation. | Run `gregale github connect` once. |
| `409 source_ref_stale` | The branch moved after this workflow's commit was selected. | Let the newer run deploy, or rerun from the current head. |
| `503 source_ref_unavailable` | GitHub or Gregale's source fetch had a transient failure. | Rerun the workflow. |
| `413 source_too_large` | The repository tarball is over your plan's source limit. | Trim the repository or change plan. |
| `400 invalid_ref` | `ref` is not a branch, tag, or SHA. | Pin a 40-character SHA. |
| `429 plan_limit_*` | A plan limit on concurrency or memory was reached. | Wait for a slot, or change plan. |

On failure the Action adds an error annotation with the API's problem code
and detail.

## Where the scripts come from

`src/run.sh`, `src/cli.sh` and `src/annotate.sh` are copies of the deploy
scripts in Gregale's main repository,
[`poyrazK/faas`](https://github.com/poyrazK/faas/tree/main/.github/actions/deploy).
[`UPSTREAM`](./UPSTREAM) records the release they were taken from and any
local patch, and `scripts/sync-upstream.sh <tag>` refreshes them.

## License

MIT. See [LICENSE](LICENSE).
