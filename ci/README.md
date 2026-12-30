# CI workflow

`ci.yml` is the GitHub Actions workflow for this project. It type-checks, tests and builds on Node 20 and 22, runs the CLI against the example topologies, and publishes the browser demo to GitHub Pages.

It is kept here instead of `.github/workflows/ci.yml` because the credential used to publish the repository does not include the `workflow` scope. GitHub refuses pushes that add or modify files under `.github/workflows/` without that scope.

To enable CI, copy the file into place and push with a token that has the `workflow` scope:

```bash
mkdir -p .github/workflows
cp ci/ci.yml .github/workflows/ci.yml
git add .github/workflows/ci.yml
git commit -m "Enable CI workflow"
git push
```

Then set Settings → Pages → Source to "GitHub Actions" so the demo job can publish.
