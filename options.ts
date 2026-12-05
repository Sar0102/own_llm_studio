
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

export interface WorkflowMonitorHandlers {
  readonly onUpdated?: (workflow: Workflow) => void;
  readonly onCompleted: (workflow: Workflow) => Promise<void>;
  readonly onError: (error: Error) => Promise<void>;
}

interface MonitoringSession {
  readonly workflow: ActiveWorkflow;
  readonly handlers: WorkflowMonitorHandlers;
}

export class WorkflowMonitor implements Disposable {
  private session?: MonitoringSession;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  private failedAttempts = 0;
  private pollingIntervalMs = POLLING_INTERVAL_MS;

  /**
   * Creates a workflow monitor.
   *
   * @param repository - Workflow repository.
   */
  constructor(
    private readonly repository: WorkflowRepository,
  ) {}

  /**
   * Starts workflow monitoring.
   *
   * @param workflow - Active workflow metadata.
   * @param handlers - Monitoring event handlers.
   * @returns Nothing.
   * @throws Error when monitoring cannot be started.
   */
  start(
    workflow: ActiveWorkflow,
    handlers: WorkflowMonitorHandlers,
  ): void {
    if (this.disposed) {
      throw new Error('Workflow monitor is disposed');
    }

    if (this.session) {
      if (this.isSameWorkflow(workflow)) {
        return;
      }

      throw new Error(
        'Another workflow is being monitored',
      );
    }

    const session: MonitoringSession = {
      workflow,
      handlers,
    };

    this.session = session;

    void this.poll(session);
  }

  /**
   * Executes a polling iteration and schedules the next one.
   *
   * @param session - Current monitoring session.
   * @returns Promise resolved after polling.
   */
  private async poll(
    session: MonitoringSession,
  ): Promise<void> {
    if (this.session !== session) {
      return;
    }

    try {
      await this.fetchWorkflowStatus(session);
    } finally {
      if (this.session === session) {
        this.scheduleNextPoll(session);
      }
    }
  }

  /**
   * Retrieves and processes workflow status.
   *
   * @param session - Current monitoring session.
   * @returns Promise resolved after status processing.
   */
  private async fetchWorkflowStatus(
    session: MonitoringSession,
  ): Promise<void> {
    let workflow: Workflow;

    try {
      workflow = await this.repository.get(
        session.workflow.name,
      );
    } catch (error: unknown) {
      await this.handleRequestError(session, error);

      return;
    }

    if (this.session !== session) {
      return;
    }

    this.resetRetryState();
    this.notifyUpdated(session, workflow);

    if (
      this.session === session &&
      isTerminalPhase(workflow.status?.phase)
    ) {
      await this.finishMonitoring(
        session,
        () => session.handlers.onCompleted(workflow),
      );
    }
  }

  /**
   * Handles a failed workflow status request.
   *
   * @param session - Current monitoring session.
   * @param error - Request error.
   * @returns Promise resolved after error processing.
   */
  private async handleRequestError(
    session: MonitoringSession,
    error: unknown,
  ): Promise<void> {
    if (this.session !== session) {
      return;
    }

    this.failedAttempts++;

    if (this.failedAttempts >= MAX_FAILED_ATTEMPTS) {
      const monitoringError =
        error instanceof Error
          ? error
          : new Error('Unknown workflow monitoring error');

      logger.error('Workflow monitoring retry limit reached', {
        workflowName: session.workflow.name,
        failedAttempts: this.failedAttempts,
      });

      await this.finishMonitoring(
        session,
        () => session.handlers.onError(monitoringError),
      );

      return;
    }

    this.increasePollingInterval();

    logger.warn('Workflow status request failed', {
      workflowName: session.workflow.name,
      failedAttempts: this.failedAttempts,
      maxAttempts: MAX_FAILED_ATTEMPTS,
      retryDelayMs: this.pollingIntervalMs,
    });
  }

  /**
   * Notifies the subscriber about a workflow update.
   *
   * @param session - Current monitoring session.
   * @param workflow - Updated workflow data.
   * @returns Nothing.
   */
  private notifyUpdated(
    session: MonitoringSession,
    workflow: Workflow,
  ): void {
    try {
      session.handlers.onUpdated?.(workflow);
    } catch {
      logger.error('Workflow update handling failed', {
        workflowName: session.workflow.name,
      });
    }
  }

  /**
   * Executes the final handler and stops monitoring.
   *
   * @param session - Current monitoring session.
   * @param handler - Completion or error handler.
   * @returns Promise resolved after finalization.
   */
  private async finishMonitoring(
    session: MonitoringSession,
    handler: () => Promise<void>,
  ): Promise<void> {
    try {
      await handler();

      if (this.session === session) {
        this.stop();
      }
    } catch {
      logger.error('Workflow finalization failed', {
        workflowName: session.workflow.name,
      });
    }
  }

  /**
   * Schedules the next polling iteration.
   *
   * @param session - Current monitoring session.
   * @returns Nothing.
   */
  private scheduleNextPoll(
    session: MonitoringSession,
  ): void {
    this.timer = setTimeout((): void => {
      this.timer = undefined;

      void this.poll(session);
    }, this.pollingIntervalMs);
  }

  /**
   * Increases the polling interval using exponential backoff.
   *
   * @returns Nothing.
   */
  private increasePollingInterval(): void {
    this.pollingIntervalMs = Math.min(
      this.pollingIntervalMs * BACKOFF_MULTIPLIER,
      MAX_POLLING_INTERVAL_MS,
    );
  }

  /**
   * Resets the retry counter and polling interval.
   *
   * @returns Nothing.
   */
  private resetRetryState(): void {
    this.failedAttempts = 0;
    this.pollingIntervalMs = POLLING_INTERVAL_MS;
  }

  /**
   * Checks whether the workflow is already monitored.
   *
   * @param workflow - Workflow metadata.
   * @returns True when the same workflow is monitored.
   */
  private isSameWorkflow(
    workflow: ActiveWorkflow,
  ): boolean {
    return (
      this.session?.workflow.name === workflow.name &&
      this.session?.workflow.namespace === workflow.namespace
    );
  }

  /**
   * Stops monitoring and resets internal state.
   *
   * @returns Nothing.
   */
  private stop(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);

      this.timer = undefined;
    }

    this.session = undefined;
    this.resetRetryState();
  }

  /**
   * Disposes monitoring resources.
   *
   * @returns Nothing.
   */
  dispose(): void {
    this.disposed = true;

    this.stop();
  }
}
