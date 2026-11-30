# Security scan evidence

## Passive ZAP baseline

The weekly [Passive ZAP baseline](https://github.com/IgorK834/SecureDesk/actions/workflows/zap.yml)
workflow starts a fresh Compose demo and passively reviews fixed requests to the SPA, sign-in
page, health endpoint and own-profile endpoint on an internal Docker network. The own-profile
requests use one disposable Guest session and one disposable Manager session staged for initial
password change. Download the [latest verified HTML report](https://github.com/IgorK834/SecureDesk/actions/runs/46514740114/artifacts/15426085422).
Each report is available for 14 days. The workflow run list contains newer reports as they are generated.

The checked-in [alert exceptions](../../deploy/zap/zap-rules.tsv) require a passive rule ID and a
reason. An unreviewed high alert fails the job. The OpenAPI check can be added when the versioned
endpoint lands.

## Dependency checks

The [grouped Dependabot PR](https://github.com/IgorK834/SecureDesk/pull/230) ran CI. The
[main-branch CycloneDX SBOM](https://github.com/IgorK834/SecureDesk/actions/runs/46468413975/artifacts/15402881428)
passed schema validation before upload. The dependency job also runs the production npm audit against
a temporary lockfile containing a [known high advisory](https://github.com/advisories/GHSA-35jh-r3h4-6jhm)
and checks that the gate rejects it.
