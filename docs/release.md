# Release and verify SecureDesk images

The [Signed release workflow](../.github/workflows/release.yml) runs for version tags. It publishes
the frontend, backend and database tools images to GHCR. It signs each digest with the workflow's
GitHub OIDC identity, attaches a validated CycloneDX SBOM and generates SLSA provenance. The
GitHub Release includes conventional commit notes, the digest list, the chart and the audit PDF.

## Verify a release

Install Cosign and `slsa-verifier`. Set the source to the GitHub repository that built the release.
Use the image digests from `image-digests.txt` in the release assets. These commands verify one
digest. Repeat them for each image.

```bash
source=github.com/IgorK834/SecureDesk
tag=v0.2.0
image='ghcr.io/igork834/securedesk-backend@sha256:<release-digest>'
identity="https://$source/.github/workflows/release.yml@refs/tags/$tag"
issuer=https://token.actions.githubusercontent.com

cosign verify --certificate-identity "$identity" --certificate-oidc-issuer "$issuer" "$image"
cosign verify-attestation --type cyclonedx --certificate-identity "$identity" \
  --certificate-oidc-issuer "$issuer" "$image"
slsa-verifier verify-image "$image" --source-uri "$source" --source-tag "$tag"
```

The reusable SLSA builder uses its version tag so the verifier can recognize the builder identity.
For a fork release, use the fork's case-sensitive GitHub owner and repository in `source` and its
lowercase GHCR namespace in `image`.

## Install the chart

Use the chart in [deploy/helm](../deploy/helm/securedesk/) or the chart archive from a GitHub
Release. Create the existing Kubernetes Secret with `CSRF_SECRET`, `TOTP_ENCRYPTION_KEY`,
`CAPTCHA_HMAC_SECRET` and `AUDIT_SUBJECT_PEPPER` in the target namespace. Values should be
independently generated. The encryption key encodes exactly 32 bytes as Base64. Configure
`appOrigin` to match the public HTTPS origin and set `ingress` as needed. The release chart defaults
to the three signed image digests. The chart uses a persistent SQLite volume pending the application
database-layer port. Use a Kubernetes network provider that enforces NetworkPolicies.

The bundled database subcharts can be started for development with `postgresql.enabled` and
`redis.enabled`. They use `POSTGRES_PASSWORD` and `REDIS_PASSWORD` from `securedesk-databases`,
a separate existing Secret.
The kind smoke test enables both services and verifies deployment readiness.

The backend init container migrates the SQLite volume and seeds the initial accounts. The
generated passwords are stored separately in the credentials claim. Restrict access to that
claim and rotate temporary passwords at first login.
