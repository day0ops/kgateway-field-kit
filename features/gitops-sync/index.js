import { Feature } from '../../src/lib/feature.js';
import { GitOpsRepo } from '../../src/lib/gitops-repo.js';
import { ArgoCdStatus } from '../../src/lib/argocd-status.js';

/** Commits a use case's rendered feature YAML to the external GitOps repo and waits for ArgoCD to report it synced/healthy. */
export class GitopsSyncFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.useCaseName = config.useCaseName;
    this.renderedDocs = config.renderedDocs || [];
    this.repoURL = config.repoURL;
    this.targetRevision = config.targetRevision || 'main';
    this.timeout = config.timeout ?? 300;
  }

  /** @throws {Error} if config.useCaseName or config.repoURL is missing */
  validate() {
    if (!this.useCaseName) {
      throw new Error('gitops-sync requires config.useCaseName');
    }
    if (!this.repoURL) {
      throw new Error('gitops-sync requires config.repoURL');
    }
    return true;
  }

  /** @returns {Array<{name: string, required: boolean, description: string}>} */
  envVars() {
    return GitOpsRepo.envVars();
  }

  async deploy() {
    GitOpsRepo.checkGithubToken();
    await GitOpsRepo.ensureClone(this.repoURL, this.targetRevision);
    await GitOpsRepo.writeUseCase(this.useCaseName, this.renderedDocs);
    await GitOpsRepo.commitAndPush(`deploy use case: ${this.useCaseName}`);
    await ArgoCdStatus.waitForExists(this.useCaseName, {
      timeout: this.timeout,
      spinner: this.spinner,
    });
    await ArgoCdStatus.forceRefresh(this.useCaseName);
    await ArgoCdStatus.waitForHealthy(this.useCaseName, {
      timeout: this.timeout,
      spinner: this.spinner,
    });
  }

  async cleanup() {
    this.validate();
    GitOpsRepo.checkGithubToken();
    await GitOpsRepo.ensureClone(this.repoURL, this.targetRevision);
    await GitOpsRepo.removeUseCase(this.useCaseName);
    await GitOpsRepo.commitAndPush(`remove use case: ${this.useCaseName}`);
  }
}
