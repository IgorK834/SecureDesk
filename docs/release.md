# Release and verify SecureDesk images

The [Signed release workflow](../.github/workflows/release.yml) runs for version tags. It publishes
the frontend, backend and database tools images to GHCR. It signs each digest with the workflow's
GitHub OIDC identity, attaches a validated CycloneDX SBOM and generates SLSA provenance. The
workflow verifies all three against every image digest before publishing the GitHub Release. Release
assets include conventional commit notes, the digest list, the chart and the audit PDF.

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
GHCR packages begin private. Run `docker login ghcr.io` with package read access when verifying or
pulling private images.

## Install the chart

Use the chart in [deploy/helm](../deploy/helm/securedesk/) or the chart archive from a GitHub
Release. Create these Kubernetes Secrets in the target namespace.

| Default Secret         | Required keys                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `securedesk-app`       | `DATABASE_URL` using `securedesk_app`, `CSRF_SECRET`, `TOTP_ENCRYPTION_KEY`, `CAPTCHA_HMAC_SECRET`, `AUDIT_SUBJECT_PEPPER`                          |
| `securedesk-migrator`  | `DATABASE_MIGRATOR_URL` using `securedesk_migrator`                                                                                                 |
| `securedesk-databases` | `POSTGRES_PASSWORD`, `SECUREDESK_MIGRATOR_PASSWORD`, `SECUREDESK_APP_PASSWORD` for the bundled PostgreSQL, and `REDIS_PASSWORD` if Redis is enabled |

Generate the three database role passwords independently and use the matching role password in each
connection URL. With the bundled PostgreSQL, use the service `<release-name>-postgresql` and database
`securedesk`. The TOTP key is the Base64 encoding of exactly 32 bytes. Configure `appOrigin` for
the public HTTPS origin and set `ingress` as needed. Use a Kubernetes network provider that
enforces NetworkPolicies.

The backend init container runs PostgreSQL migrations through the migrator role and seeds the
initial accounts. The credentials claim holds the generated temporary passwords. Restrict access
to the claim. The kind smoke test enables both bundled database services and checks readiness through
the frontend proxy.

For private GHCR images, set `imagePullSecrets[0].name` to an existing registry Secret in the
release namespace. Both workloads, including the database migration init container, use it to pull
the release images.
