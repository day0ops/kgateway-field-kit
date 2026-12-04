import { FeatureManager } from '../src/lib/feature.js';
import { CertManagerFeature } from './cert-manager/index.js';
import { ExternalDnsFeature } from './external-dns/index.js';
import { AwsLoadBalancerControllerFeature } from './aws-load-balancer-controller/index.js';
import { KeycloakFeature } from './keycloak/index.js';
import { TelemetryFeature } from './telemetry/index.js';
import { ArgoCdFeature } from './argocd/index.js';
import { DevPortalFeature } from './dev-portal/index.js';
import { ArgoRolloutsFeature } from './argo-rollouts/index.js';

FeatureManager.register('cert-manager', CertManagerFeature);
FeatureManager.register('external-dns', ExternalDnsFeature);
FeatureManager.register('aws-load-balancer-controller', AwsLoadBalancerControllerFeature);
FeatureManager.register('keycloak', KeycloakFeature);
FeatureManager.register('telemetry', TelemetryFeature);
FeatureManager.register('argocd', ArgoCdFeature);
FeatureManager.register('dev-portal', DevPortalFeature);
FeatureManager.register('argo-rollouts', ArgoRolloutsFeature);
