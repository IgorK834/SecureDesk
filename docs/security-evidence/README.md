# Security scan evidence

The weekly [Passive ZAP baseline](https://github.com/IgorK834/SecureDesk/actions/workflows/zap.yml)
workflow starts a fresh Compose demo and passively reviews fixed requests to the SPA, sign-in
page, health endpoint and own-profile endpoint on an internal Docker network. The own-profile
requests use one disposable Guest session and one disposable Manager session staged for initial
password change. Choose a completed run and
download the `zap-passive-baseline` artifact. Each report is available for 14 days.

The checked-in [alert exceptions](../../deploy/zap/zap-rules.tsv) require a passive rule ID and a
reason. An unreviewed high alert fails the job. The OpenAPI check can be added when the versioned
endpoint lands.
