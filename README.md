# kgateway Field Kit

[![CI](https://img.shields.io/github/actions/workflow/status/day0ops/kgateway-field-kit/ci.yml?branch=main&label=CI)](https://github.com/day0ops/kgateway-field-kit/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/day0ops/kgateway-field-kit)](LICENSE)

Provision, install, demo, and test [kgateway](https://kgateway.dev/) - Solo.io's commercial Solo Enterprise for kgateway. A Bun CLI (`kgwfk`) for cloud infrastructure provisioning and kgateway installation on Kubernetes clusters, with a platform addon stack, a library of demo use cases covering routing, gRPC transcoding, JWT auth, observability, and the Developer Portal, full-screen TUI walkthroughs, and customer-facing runbook generation.

It installs onto any Kubernetes cluster you already have, or provisions AWS EKS through Terraform, through the same set of commands, then layers kgateway features and demo use cases on top through a small YAML-based config system. Everything here (provisioning, installation, use case deployment) is scriptable, so a full environment can go from nothing to a working demo in one command.

## Prerequisites

Ensure you have the following installed:

- **[bun](https://bun.sh)** >= 1.3 - JavaScript runtime and package manager
- **kubectl** - Kubernetes CLI
- **helm** 3.x - Kubernetes package manager
- **[Terraform](https://www.terraform.io/)** 1.x - for cloud cluster provisioning
- **AWS credentials** (EKS only) - permission to create EKS clusters, VPCs, and IAM roles (`aws sts get-caller-identity` should succeed)
- **Solo Enterprise for kgateway license** - with Developer Portal entitlement

> [!IMPORTANT]
> Run `kgwfk` under Bun, not Node. Walkthrough steps against self-signed or mTLS Gateways rely on TLS options only Bun's `fetch` supports.

## Install

```bash
bun install
```

To use the `kgwfk` command directly instead of `bun run src/cli.js`, link it globally:

```bash
bun link
```

Then verify all required tools are installed:

```bash
kgwfk check-deps
```

## Quick Start

The fastest path to a running demo: point `kubectl` at any cluster you already have (kind, minikube, Docker Desktop, a real cluster), then install kgateway and its addons in one shot.

```bash
export ENTERPRISE_KGATEWAY_LICENSE=your-enterprise-kgateway-license-key

kgwfk base install -p local-single-cluster
```

> [!TIP]
> Prefer a cloud cluster? See [Step-by-Step Workflow](#step-by-step-workflow) below.

## Configuration

Three-layer config system, plus use cases and walkthroughs:

```
config/
├── infra/          # Where clusters run - provider, region       (Kind: InfraProfile)
├── profiles/       # What gets installed - version, addons       (Kind: Profile)
├── environments/   # DNS, TLS, domain settings per environment   (Kind: Environment)
├── usecases/       # Demo scenarios deployed on top of a profile
└── walkthroughs/   # Full-screen TUI demo walkthroughs
```

Profiles reference an infra profile via `spec.infra` and an environment via `spec.environment`. A profile without `spec.infra` installs onto whatever kubectl context is active. See [docs/reference.md](docs/reference.md) for the full list of built-in infra and installation profiles.

## Step-by-Step Workflow

### 1. Provision base infrastructure

> [!TIP]
> If you already have a Kubernetes cluster and `kubectl` is pointed at it, skip to step 2.

```bash
kgwfk base infra cloud provision -p eks-single-cluster
source $(kgwfk base infra cloud env -p eks-single-cluster)
```

### 2. Install kgateway

```bash
export ENTERPRISE_KGATEWAY_LICENSE=your-enterprise-kgateway-license-key

kgwfk base install
```

Pick your [installation profile](docs/reference.md#installation-profiles) and follow the prompts. For EKS, use the `eks-enterprise-kgateway-complete` profile - it binds to the `eks-single-cluster` infra profile and `aws-dev` environment automatically.

> [!IMPORTANT]
> Addons such as Keycloak and telemetry need credentials set as environment variables before install. See [docs/reference.md](docs/reference.md#environment-variables).

### 3. Install use cases

```bash
kgwfk usecase deploy
```

Pick your preferred use case and follow the prompts. For example, `routing-transcoding` exposes a gRPC service as REST with zero native handler.

### 4. Run a walkthrough (optional)

```bash
kgwfk walkthrough run
```

Walkthroughs are guided, full-screen TUI demos that apply resources and verify them step by step.

### 5. Clean up

```bash
kgwfk usecase clean -n <usecase> && kgwfk base clean -a
kgwfk base infra cloud destroy -p eks-single-cluster   # cloud only
```

> [!CAUTION]
> `base infra cloud destroy` tears down the EKS cluster and everything running on it. It cannot be undone.

## More

See [docs/reference.md](docs/reference.md) for the full CLI reference, built-in infra/installation profiles, platform addons, use cases, environment variables, EKS node sleep scheduling, runbook generation, and development commands.
