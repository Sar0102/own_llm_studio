
import { randomUUID } from 'node:crypto';
import { EventEmitter, type Disposable } from 'vscode';

import { getLogger } from '../../../utils/logger';
import { ArgoRequestError } from '../../argo-request-error';

import type { WorkflowRepository } from '../repositories/workflow-repository';
import type { WorkflowExecutionGuard } from '../workflow-execution-guard';
import type { WorkflowExecutionStorage } from '../workflow-execution-storage';

import type {
  ActiveWorkflow,
  Workflow,
  WorkflowExecutionState,
} from '../workflow.types';

import type { WorkflowMonitor } from './workflow-monitor';

const logger = getLogger('argo:workflow-service');

const SUBMISSION_REJECTED_STATUS_CODES: ReadonlySet<number> =
  new Set([400, 401, 403, 422, 428]);

export class WorkflowService implements Disposable {
  private readonly stateEmitter =
    new EventEmitter<WorkflowExecutionState>();

  readonly onStateChanged = this.stateEmitter.event;

  private currentWorkflow: Workflow | undefined;
  private lastError: string | undefined;

  /**
   * Creates a workflow execution service.
   *
   * @param repository - Workflow repository.
   * @param guard - Workflow execution guard.
   * @param storage - Active workflow storage.
   * @param namespace - Argo namespace.
   * @param monitor - Workflow status monitor.
   * @param notifyError - User error notification handler.
   */
  constructor(
    private readonly repository: WorkflowRepository,
    private readonly guard: WorkflowExecutionGuard,
    private readonly storage: WorkflowExecutionStorage,
    private readonly namespace: string,
    private readonly monitor: WorkflowMonitor,
    private readonly notifyError: (message: string) => void,
  ) {}

  /**
   * Submits a workflow and starts monitoring.
   *
   * @param templateName - Workflow template name.
   * @param parameters - Workflow input parameters.
   * @returns Submitted workflow.
   * @throws Error when workflow submission fails.
   */
  async run(
    templateName: string,
    parameters: Readonly<Record<string, string>>,
  ): Promise<Workflow> {
    if (this.storage.get() || !this.guard.tryAcquire()) {
      throw new Error('Another workflow is already active');
    }

    this.currentWorkflow = undefined;
    this.lastError = undefined;

    this.publishState();

    const activeWorkflow: ActiveWorkflow = {
      name: `gd-${randomUUID()}`,
      namespace: this.namespace,
    };

    await this.saveExecution(activeWorkflow);

    let workflow: Workflow;

    try {
      workflow = await this.repository.submit(
        templateName,
        parameters,
        activeWorkflow.name,
      );
    } catch (error: unknown) {
      await this.handleSubmissionError(
        activeWorkflow,
        error,
      );

      throw error;
    }

    this.currentWorkflow = workflow;
    this.publishState();

    this.startMonitoringSafely(activeWorkflow);

    return workflow;
  }

  /**
   * Restores monitoring for a previously active workflow.
   *
   * @returns Nothing.
   * @throws Error when stored workflow restoration fails.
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

    this.currentWorkflow = undefined;
    this.lastError = undefined;

    this.publishState();

    try {
      this.startMonitoring(workflow);
    } catch (error: unknown) {
      this.guard.release();

      this.lastError = this.getErrorMessage(error);
      this.publishState();

      throw error;
    }
  }

  /**
   * Checks whether workflow execution is locked.
   *
   * @returns True when an active execution exists.
   */
  isRunning(): boolean {
    return (
      this.guard.isLocked() ||
      this.storage.get() !== undefined
    );
  }

  /**
   * Returns the current execution state.
   *
   * @returns Current workflow execution snapshot.
   */
  getState(): WorkflowExecutionState {
    return {
      isRunning: this.isRunning(),
      ...(this.currentWorkflow !== undefined
        ? { workflow: this.currentWorkflow }
        : {}),
      ...(this.lastError !== undefined
        ? { error: this.lastError }
        : {}),
    };
  }

  /**
   * Saves active execution before workflow submission.
   *
   * @param workflow - Active workflow metadata.
   * @returns Promise resolved after saving.
   * @throws Error when storage update fails.
   */
  private async saveExecution(
    workflow: ActiveWorkflow,
  ): Promise<void> {
    try {
      await this.storage.save(workflow);
    } catch (error: unknown) {
      this.guard.release();

      this.lastError = this.getErrorMessage(error);
      this.publishState();

      throw error;
    }
  }

  /**
   * Starts workflow status monitoring.
   *
   * @param workflow - Active workflow metadata.
   * @returns Nothing.
   */
  private startMonitoring(
    workflow: ActiveWorkflow,
  ): void {
    this.monitor.start(
      workflow,
      (updated) => this.handleWorkflowCompleted(updated),
      (error) => this.handleMonitoringError(error),
      (updated) => this.handleWorkflowUpdated(updated),
    );
  }

  /**
   * Starts monitoring without losing active execution
   * state when the monitor cannot be started.
   *
   * @param workflow - Active workflow metadata.
   * @returns Nothing.
   */
  private startMonitoringSafely(
    workflow: ActiveWorkflow,
  ): void {
    try {
      this.startMonitoring(workflow);
    } catch (error: unknown) {
      this.lastError = this.getErrorMessage(error);
      this.publishState();

      logger.error('Failed to start workflow monitoring', {
        workflowName: workflow.name,
      });
    }
  }

  /**
   * Handles a successfully retrieved workflow state.
   *
   * @param workflow - Updated workflow data.
   * @returns Nothing.
   */
  private handleWorkflowUpdated(
    workflow: Workflow,
  ): void {
    this.currentWorkflow = workflow;
    this.lastError = undefined;

    this.publishState();
  }

  /**
   * Handles workflow completion.
   *
   * @param workflow - Completed workflow data.
   * @returns Promise resolved after execution release.
   */
  private async handleWorkflowCompleted(
    workflow: Workflow,
  ): Promise<void> {
    this.currentWorkflow = workflow;
    this.lastError = undefined;

    await this.releaseExecution();
  }

  /**
   * Handles monitoring retry exhaustion.
   *
   * @param error - Last monitoring error.
   * @returns Promise resolved after execution release.
   */
  private async handleMonitoringError(
    error: Error,
  ): Promise<void> {
    this.lastError =
      `Workflow monitoring stopped: ${error.message}`;

    await this.releaseExecution();

    try {
      this.notifyError(this.lastError);
    } catch {
      logger.error('Failed to display workflow notification');
    }
  }

  /**
   * Handles workflow submission errors.
   *
   * @param workflow - Active workflow metadata.
   * @param error - Submission error.
   * @returns Promise resolved after error handling.
   */
  private async handleSubmissionError(
    workflow: ActiveWorkflow,
    error: unknown,
  ): Promise<void> {
    this.lastError = this.getErrorMessage(error);

    if (this.isSubmissionRejected(error)) {
      await this.releaseExecution();

      return;
    }

    this.publishState();
    this.startMonitoringSafely(workflow);
  }

  /**
   * Determines whether workflow submission was rejected.
   *
   * @param error - Submission error.
   * @returns True for a confirmed submission rejection.
   */
  private isSubmissionRejected(
    error: unknown,
  ): boolean {
    return (
      error instanceof ArgoRequestError &&
      SUBMISSION_REJECTED_STATUS_CODES.has(
        error.statusCode,
      )
    );
  }

  /**
   * Clears stored execution and releases the guard.
   *
   * @returns Promise resolved after execution release.
   * @throws Error when storage cleanup fails.
   */
  private async releaseExecution(): Promise<void> {
    try {
      await this.storage.clear();

      this.guard.release();
    } finally {
      this.publishState();
    }
  }

  /**
   * Publishes the current execution state.
   *
   * @returns Nothing.
   */
  private publishState(): void {
    this.stateEmitter.fire(this.getState());
  }

  /**
   * Extracts a readable error message.
   *
   * @param error - Unknown error value.
   * @returns Error message.
   */
  private getErrorMessage(error: unknown): string {
    return error instanceof Error
      ? error.message
      : 'Unknown workflow execution error';
  }

  /**
   * Disposes workflow service resources.
   *
   * @returns Nothing.
   */
  dispose(): void {
    this.stateEmitter.dispose();

    this.currentWorkflow = undefined;
    this.lastError = undefined;
  }
}
