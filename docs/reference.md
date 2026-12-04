# kgateway Field Kit Reference

## CLI reference

```
kgwfk version [-s|--short]              # CLI version
kgwfk check-deps                        # verify kubectl/helm/terraform are installed

kgwfk profile list                      # list config/profiles/*.yaml

kgwfk base install [-p <profile>] [--infra <name>] [--context <name>] [--no-prompt] [--skip-addons]
kgwfk base clean   [-p <profile>] [--infra <name>] [--context <name>] [--no-prompt] [-a|--addons]
kgwfk base clean-addons [--context <name>] [--no-prompt]

kgwfk base infra cloud list
kgwfk base infra cloud provision [-p <infra-profile>] [-y]
kgwfk base infra cloud destroy   [-p <infra-profile>] [-y]
kgwfk base infra cloud sleep     [-p <infra-profile>] [-c <cluster-index>] [-y] [--dry-run]
kgwfk base infra cloud wake      [-p <infra-profile>] [-c <cluster-index>] [--dry-run]
kgwfk base infra cloud status    [-p <infra-profile>]
kgwfk base infra cloud env       [-p <infra-profile>] [--print]

kgwfk usecase list
kgwfk usecase deploy [-n <name>] [--timeout <seconds>] [--context <name>] [-y] [--no-test]
kgwfk usecase status [-n <name>] [--context <name>]
kgwfk usecase clean  [-n <name>] [--context <name>] [--no-prompt] [-f|--force]

kgwfk walkthrough list
kgwfk walkthrough run   [-n <name>] [--context <name>]
kgwfk walkthrough clean [-n <name>] [--context <name>] [-f|--force]

kgwfk runbook generate [-o <dir>] [--no-html]
```

> [!TIP]
> Commands that take a name prompt interactively when it is omitted.

## Infra profiles

| Name | Provider | Description |
| --- | --- | --- |
| `eks-single-cluster` | `eks` | Single-cluster EKS, 2 x `t3.xlarge` private nodes, `aws-dev` environment, scheduled node sleep |

## Installation profiles

| Name | Infra | Environment | Description |
| --- | --- | --- | --- |
| `local-single-cluster` | bring-your-own | `local` | Any existing cluster, Keycloak OIDC login and full observability, Cloudflare DNS-01 |
| `eks-enterprise-kgateway-complete` | `eks-single-cluster` | `aws-dev` | EKS with every platform addon, Route53 DNS-01 |
| `enterprise-capabilities-tour` | bring-your-own | `local` | Minimal install backing the `enterprise-capabilities-tour` walkthrough, self-signed certs |

> [!NOTE]
> `kgwfk base install` resolves the target cluster in this order: `--context`, `--infra`, the profile's `spec.infra`, a kubectl context matching a provisioned infra profile, the sole provisioned infra profile, then an interactive prompt.

## Platform addons

Profiles declare a `spec.addons[]` array to install a platform layer alongside kgateway: `cert-manager`, `external-dns`, `aws-load-balancer-controller`, `keycloak`, `telemetry` (Prometheus/Grafana/Loki/Tempo), `argocd`, and `dev-portal`. Every addon installs a bare, working platform instance only, with no demo-specific content (Keycloak realms, custom dashboards, published API products). Pre-gateway addons install before the kgateway chart; `argocd` and `dev-portal` install after the Gateway comes up.

```bash
kgwfk base install -p eks-enterprise-kgateway-complete                 # kgateway + all addons
kgwfk base install -p eks-enterprise-kgateway-complete --skip-addons   # kgateway only

kgwfk base clean -p eks-enterprise-kgateway-complete -a   # also remove addons and CRDs
kgwfk base clean-addons                                   # sweep every known addon, independent of any profile
```

> [!WARNING]
> `base clean -a` also deletes addon CRDs, and `base clean-addons` removes every known addon on the current context regardless of which profile installed it.

`cert-manager` and `external-dns` support two DNS-01 providers: `route53` (EKS profiles, zero credentials since the vendored Terraform module attaches a Route53 IAM policy to the worker node role) and `cloudflare` (local/BYO profiles wanting a real public hostname).

> [!IMPORTANT]
> The `cloudflare` provider requires `CLOUDFLARE_API_TOKEN` to be set.

## Use cases

| Name | Description |
| --- | --- |
| `routing-canary` | Weighted v1/v2 traffic split |
| `routing-grpc` | Native `GRPCRoute` with header/path routing |
| `routing-transcoding` | gRPC exposed as REST, zero native handler |
| `auth-jwt` | Keycloak JWT protecting writes, `/v1/whoami` |
| `observability-chaos` | Retry/circuit-breaking with RED metrics |
| `portal-api` | Publish skygate as a Developer Portal API product |

Use cases apply directly to the cluster by default. Those marked `gitops: true` (currently `portal-api`) are rendered to static YAML, committed into `usecases/<name>/` in this repository, pushed, and synced by the `argocd` addon's `ApplicationSet`; `deploy` waits for ArgoCD to report the Application `Synced`/`Healthy`. `auth-jwt` bootstraps its Keycloak realm directly through the Admin API, since there is no Kubernetes CRD for a realm.

> [!IMPORTANT]
> GitOps use cases commit and push to this repository, so they need a `GITHUB_TOKEN` with write access.

After deploy, each use case runs its tests unless `--no-test` is passed.

## Walkthroughs

| Name | Description |
| --- | --- |
| `enterprise-capabilities-tour` | Replicates the labs of the Enterprise kgateway workshop in sequence, one screen per lab |
| `progressive-hardening` | Harden one route from plain HTTP through TLS to AuthN via Keycloak |
| `portal-api-key` | Verify a self-service Portal API key gates and rate-limits traffic (requires the `portal-api` use case) |

## Runbook generation

`kgwfk runbook generate` prompts for addons, use cases, and walkthroughs, then writes a customer-facing Markdown runbook (plus HTML unless `--no-html`) to the output directory.

## Environment variables

| Variable | Required for |
| --- | --- |
| `ENTERPRISE_KGATEWAY_LICENSE` | `base install` |
| `KEYCLOAK_ADMIN_USERNAME`, `KEYCLOAK_ADMIN_PASSWORD`, `KEYCLOAK_POSTGRES_USER`, `KEYCLOAK_POSTGRES_PASSWORD` | `keycloak` addon |
| `GRAFANA_ADMIN_USERNAME`, `GRAFANA_ADMIN_PASSWORD` | `telemetry` addon |
| `CLOUDFLARE_API_TOKEN` | `cert-manager`/`external-dns` with the `cloudflare` provider |
| `GITHUB_TOKEN` | GitOps use cases |
| `AWS_PROFILE` | EKS provisioning (AWS CLI profile to provision with) |
| `DEBUG` | Verbose logging |

## EKS node sleep

Worker nodes can be scaled to zero between sessions to save cost:

```bash
kgwfk base infra cloud sleep -p eks-single-cluster   # scale worker nodes to zero
kgwfk base infra cloud wake -p eks-single-cluster    # scale back up
```

> [!IMPORTANT]
> `sleep` requires `spec.settings.nodes.min: 0` on the infra profile (AWS rejects a desired capacity below the ASG's min size).

> [!NOTE]
> `eks-single-cluster` sets this along with `enable_node_sleep_schedule: true` and `node_sleep_timezone: Australia/Sydney`, so nodes also sleep automatically at 18:30 and wake at 08:00 Sydney time, Monday to Friday.

## Development

```bash
bun test          # full test suite
bun run lint      # eslint
bun run format    # prettier
```

> [!NOTE]
> [CI](../.github/workflows/ci.yml) runs ESLint, Prettier, yamllint on `config/`, and the unit tests on every push and pull request to `main`.
