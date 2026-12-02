
import { randomUUID } from 'node:crypto';

import { getLogger } from '../../../utils/logger';
import { ArgoRequestError } from '../../argo-request-error';
import type { WorkflowRepository } from '../repositories/workflow-repository';
import type { WorkflowExecutionGuard } from '../workflow-execution-guard';
import type { WorkflowExecutionStorage } from '../workflow-execution-storage';
import type {
  ActiveWorkflow,
  Workflow,
} from '../workflow.types';
import type { WorkflowMonitor } from './workflow-monitor';

const logger = getLogger('argo:workflow-service');

export class WorkflowService {
  /**
   * Creates a workflow service.
   *
   * @param repository - Workflow repository.
   * @param guard - Workflow execution guard.
   * @param storage - Active workflow storage.
   * @param namespace - Argo namespace.
   * @param monitor - Workflow status monitor.
   */
  constructor(
    private readonly repository: WorkflowRepository,
    private readonly guard: WorkflowExecutionGuard,
    private readonly storage: WorkflowExecutionStorage,
    private readonly namespace: string,
    private readonly monitor: WorkflowMonitor,
  ) {}

  /**
   * Starts a workflow and initiates status monitoring.
   *
   * @param templateName - Selected workflow template name.
   * @param parameters - Validated workflow parameters.
   * @returns Created workflow.
   * @throws Error when execution is locked or submission fails.
   */
  async run(
    templateName: string,
    parameters: Readonly<Record<string, string>>,
  ): Promise<Workflow> {
    if (this.storage.get() || !this.guard.tryAcquire()) {
      throw new Error('Another workflow is already active');
    }

    const activeWorkflow: ActiveWorkflow = {
      name: `gd-${randomUUID()}`,
      namespace: this.namespace,
    };

    try {
      await this.storage.save(activeWorkflow);
    } catch (error: unknown) {
      this.guard.release();

      throw error;
    }

    let shouldMonitor = true;

    try {
      return await this.repository.submit(
        templateName,
        parameters,
        activeWorkflow.name,
      );
    } catch (error: unknown) {
      if (this.isSubmissionRejected(error)) {
        shouldMonitor = false;

        await this.storage.clear();
        this.guard.release();
      }

      throw error;
    } finally {
      if (shouldMonitor) {
        try {
          this.startMonitoring(activeWorkflow);
        } catch {
          logger.error('Failed to start workflow monitoring', {
            workflowName: activeWorkflow.name,
          });
        }
      }
    }
  }

  /**
   * Restores monitoring of a previously active workflow.
   *
   * @returns Nothing.
   * @throws Error when monitoring cannot be restored.
   */
  restore(): void {
    const workflow = this.storage.get();

    if (!workflow) {
      return;
    }

    if (workflow.namespace !== this.namespace) {
      throw new Error('Stored workflow namespace mismatch');
    }

    if (!this.guard.tryAcquire()) {
      return;
    }

    try {
      this.startMonitoring(workflow);
    } catch (error: unknown) {
      this.guard.release();

      throw error;
    }
  }

  /**
   * Checks whether a workflow execution is active.
   *
   * @returns True when workflow execution is blocked.
   */
  isRunning(): boolean {
    return (
      this.guard.isLocked() ||
      this.storage.get() !== undefined
    );
  }

  /**
   * Starts monitoring the active workflow.
   *
   * @param workflow - Active workflow metadata.
   * @returns Nothing.
   */
  private startMonitoring(
    workflow: ActiveWorkflow,
  ): void {
    this.monitor.start(
      workflow,
      async (): Promise<void> => {
        await this.storage.clear();
        this.guard.release();
      },
    );
  }

  /**
   * Checks whether workflow submission was explicitly rejected.
   *
   * @param error - Workflow submission error.
   * @returns True when submission was explicitly rejected.
   */
  private isSubmissionRejected(
    error: unknown,
  ): boolean {
    return (
      error instanceof ArgoRequestError &&
      (
        error.statusCode === 401 ||
        error.statusCode === 403
      )
    );
  }
}
