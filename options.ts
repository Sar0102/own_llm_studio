
import type { Disposable } from 'vscode';

import { getLogger } from '../../../utils/logger';
import type { WorkflowRepository } from '../repositories/workflow-repository';
import { isTerminalPhase } from '../workflow-status';
import type {
  ActiveWorkflow,
  Workflow,
} from '../workflow.types';

const logger = getLogger('argo:workflow-monitor');

const POLLING_INTERVAL_MS = 5_000;
const MAX_POLLING_INTERVAL_MS = 30_000;
const BACKOFF_MULTIPLIER = 2;
const MAX_FAILED_ATTEMPTS = 3;

type WorkflowCompletedHandler = (
  workflow: Workflow,
) => Promise<void>;

type WorkflowErrorHandler = (
  error: Error,
) => Promise<void>;

export class WorkflowMonitor implements Disposable {
  private timer?: ReturnType<typeof setTimeout>;
  private activeWorkflow?: ActiveWorkflow;
  private disposed = false;

  private pollingIntervalMs = POLLING_INTERVAL_MS;
  private failedAttempts = 0;

  /**
   * Creates a workflow monitor.
   *
   * @param repository - Workflow repository.
   */
  constructor(
    private readonly repository: WorkflowRepository,
  ) {}

  /**
   * Starts monitoring an active workflow.
   *
   * @param workflow - Active workflow metadata.
   * @param onCompleted - Workflow completion handler.
   * @param onError - Monitoring failure handler.
   * @returns Nothing.
   * @throws Error when monitoring cannot be started.
   */
  start(
    workflow: ActiveWorkflow,
    onCompleted: WorkflowCompletedHandler,
    onError: WorkflowErrorHandler,
  ): void {
    if (this.disposed) {
      throw new Error('Workflow monitor is disposed');
    }

    if (this.activeWorkflow) {
      if (
        this.activeWorkflow.name === workflow.name &&
        this.activeWorkflow.namespace === workflow.namespace
      ) {
        return;
      }

      throw new Error(
        'Another workflow is being monitored',
      );
    }

    this.activeWorkflow = workflow;

    void this.poll(onCompleted, onError);
  }

  /**
   * Retrieves and processes the current workflow status.
   *
   * @param onCompleted - Workflow completion handler.
   * @param onError - Monitoring failure handler.
   * @returns Promise resolved after status processing.
   */
  private async poll(
    onCompleted: WorkflowCompletedHandler,
    onError: WorkflowErrorHandler,
  ): Promise<void> {
    const activeWorkflow = this.activeWorkflow;

    if (!activeWorkflow) {
      return;
    }

    try {
      const workflow = await this.repository.get(
        activeWorkflow.name,
      );

      if (this.activeWorkflow !== activeWorkflow) {
        return;
      }

      this.failedAttempts = 0;
      this.pollingIntervalMs = POLLING_INTERVAL_MS;

      if (isTerminalPhase(workflow.status?.phase)) {
        try {
          await onCompleted(workflow);

          if (this.activeWorkflow === activeWorkflow) {
            this.stop();
          }
        } catch {
          logger.error(
            'Workflow completion handling failed',
            {
              workflowName: activeWorkflow.name,
            },
          );
        }
      }
    } catch (error: unknown) {
      if (this.activeWorkflow !== activeWorkflow) {
        return;
      }

      this.failedAttempts++;

      if (this.failedAttempts >= MAX_FAILED_ATTEMPTS) {
        const monitoringError =
          error instanceof Error
            ? error
            : new Error('Unknown workflow monitoring error');

        logger.error(
          'Workflow monitoring retry limit reached',
          {
            workflowName: activeWorkflow.name,
            failedAttempts: this.failedAttempts,
          },
        );

        try {
          await onError(monitoringError);

          if (this.activeWorkflow === activeWorkflow) {
            this.stop();
          }
        } catch {
          logger.error('Workflow cleanup failed', {
            workflowName: activeWorkflow.name,
          });
        }

        return;
      }

      this.pollingIntervalMs = Math.min(
        this.pollingIntervalMs * BACKOFF_MULTIPLIER,
        MAX_POLLING_INTERVAL_MS,
      );

      logger.warn('Workflow status request failed', {
        workflowName: activeWorkflow.name,
        failedAttempts: this.failedAttempts,
        maxAttempts: MAX_FAILED_ATTEMPTS,
        retryDelayMs: this.pollingIntervalMs,
      });
    } finally {
      if (this.activeWorkflow === activeWorkflow) {
        this.scheduleNextPoll(onCompleted, onError);
      }
    }
  }

  /**
   * Schedules the next workflow status request.
   *
   * @param onCompleted - Workflow completion handler.
   * @param onError - Monitoring failure handler.
   * @returns Nothing.
   */
  private scheduleNextPoll(
    onCompleted: WorkflowCompletedHandler,
    onError: WorkflowErrorHandler,
  ): void {
    this.timer = setTimeout((): void => {
      this.timer = undefined;

      void this.poll(onCompleted, onError);
    }, this.pollingIntervalMs);
  }

  /**
   * Stops monitoring and resets polling state.
   *
   * @returns Nothing.
   */
  private stop(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);

      this.timer = undefined;
    }

    this.activeWorkflow = undefined;
    this.pollingIntervalMs = POLLING_INTERVAL_MS;
    this.failedAttempts = 0;
  }

  /**
   * Disposes the monitor and releases its resources.
   *
   * @returns Nothing.
   */
  dispose(): void {
    this.disposed = true;

    this.stop();
  }
}
