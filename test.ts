
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { ArgoClient } from '../../argo-client';
import { ArgoRequestError } from '../../argo-request-error';
import { WorkflowRepository } from '../repositories/workflow-repository';
import type {
  ActiveWorkflow,
  Workflow,
  WorkflowPhase,
} from '../workflow.types';
import { WorkflowMonitor } from './workflow-monitor';

const NAMESPACE = 'getdocs-prod';

const activeWorkflow: ActiveWorkflow = {
  name: 'gd-test-workflow',
  namespace: NAMESPACE,
};

/**
 * Creates a workflow with the specified phase.
 *
 * @param phase - Current workflow phase.
 * @returns Workflow fixture.
 */
function createWorkflow(phase: WorkflowPhase): Workflow {
  return {
    metadata: activeWorkflow,
    status: { phase },
  };
}

describe('WorkflowMonitor', () => {
  let repository: WorkflowRepository;
  let monitor: WorkflowMonitor;

  const onCompleted = vi.fn<
    (workflow: Workflow) => Promise<void>
  >();

  beforeEach((): void => {
    vi.useFakeTimers();

    onCompleted.mockReset();
    onCompleted.mockResolvedValue(undefined);

    const client = new ArgoClient(
      {
        serverUrl: 'https://argo.example.com',
        namespace: NAMESPACE,
      },
      {
        getValidAccessToken: vi.fn()
          .mockResolvedValue('test-token'),
      },
    );

    repository = new WorkflowRepository(
      client,
      NAMESPACE,
    );

    vi.spyOn(repository, 'get')
      .mockResolvedValue(createWorkflow('Running'));

    monitor = new WorkflowMonitor(repository);
  });

  afterEach((): void => {
    monitor.dispose();

    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('polling', () => {
    it('should start polling immediately', async (): Promise<void> => {
      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(0);

      expect(repository.get).toHaveBeenCalledTimes(1);
      expect(repository.get).toHaveBeenCalledWith(
        activeWorkflow.name,
      );
    });

    it('should poll every five seconds after a response', async (): Promise<void> => {
      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(repository.get).toHaveBeenCalledTimes(3);
    });

    it('should not overlap polling requests', async (): Promise<void> => {
      vi.mocked(repository.get).mockImplementation(
        () =>
          new Promise<Workflow>((resolve) => {
            setTimeout(() => {
              resolve(createWorkflow('Running'));
            }, 8_000);
          }),
      );

      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(8_000);

      expect(repository.get).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(2);
    });

    it('should not start duplicate monitoring', async (): Promise<void> => {
      monitor.start(activeWorkflow, onCompleted);
      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(0);

      expect(repository.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('terminal phases', () => {
    it.each<WorkflowPhase>([
      'Succeeded',
      'Failed',
      'Error',
    ])(
      'should stop polling on terminal phase: %s',
      async (phase): Promise<void> => {
        const workflow = createWorkflow(phase);

        vi.mocked(repository.get)
          .mockResolvedValue(workflow);

        monitor.start(activeWorkflow, onCompleted);

        await vi.advanceTimersByTimeAsync(0);

        expect(onCompleted).toHaveBeenCalledTimes(1);
        expect(onCompleted).toHaveBeenCalledWith(workflow);

        await vi.advanceTimersByTimeAsync(30_000);

        expect(repository.get).toHaveBeenCalledTimes(1);
        expect(onCompleted).toHaveBeenCalledTimes(1);
      },
    );

    it('should retry completion handling without backoff', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockResolvedValue(createWorkflow('Succeeded'));

      onCompleted.mockRejectedValueOnce(
        new Error('Storage clear failed'),
      );

      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(0);

      expect(onCompleted).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_999);

      expect(onCompleted).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(onCompleted).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(30_000);

      expect(repository.get).toHaveBeenCalledTimes(2);
      expect(onCompleted).toHaveBeenCalledTimes(2);
    });
  });

  describe('exponential backoff', () => {
    it('should increase retry delay for server errors and reset it after success', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockRejectedValueOnce(
          new ArgoRequestError(500, 'Internal Server Error'),
        )
        .mockRejectedValueOnce(
          new ArgoRequestError(502, 'Bad Gateway'),
        )
        .mockRejectedValueOnce(
          new ArgoRequestError(503, 'Service Unavailable'),
        )
        .mockRejectedValueOnce(
          new ArgoRequestError(504, 'Gateway Timeout'),
        );

      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(0);

      expect(repository.get).toHaveBeenCalledTimes(1);

      // First failure: 10 seconds.
      await vi.advanceTimersByTimeAsync(9_999);

      expect(repository.get).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(2);

      // Second failure: 20 seconds.
      await vi.advanceTimersByTimeAsync(19_999);

      expect(repository.get).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(3);

      // Third failure: 30 seconds.
      await vi.advanceTimersByTimeAsync(29_999);

      expect(repository.get).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(4);

      // Fourth failure: maximum delay remains 30 seconds.
      await vi.advanceTimersByTimeAsync(29_999);

      expect(repository.get).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(5);

      // Successful response: reset to 5 seconds.
      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get).toHaveBeenCalledTimes(5);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(6);
    });

    it.each([400, 401, 403, 404, 429])(
      'should not apply backoff for HTTP %s',
      async (statusCode): Promise<void> => {
        vi.mocked(repository.get)
          .mockRejectedValue(
            new ArgoRequestError(
              statusCode,
              `HTTP ${statusCode}`,
            ),
          );

        monitor.start(activeWorkflow, onCompleted);

        await vi.advanceTimersByTimeAsync(4_999);

        expect(repository.get).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);

        expect(repository.get).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(5_000);

        expect(repository.get).toHaveBeenCalledTimes(3);

        expect(onCompleted).not.toHaveBeenCalled();
      },
    );

    it('should not apply backoff for non-HTTP errors', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockRejectedValue(new Error('Network error'));

      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(repository.get).toHaveBeenCalledTimes(3);
    });

    it('should reset backoff after a client error', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockRejectedValueOnce(
          new ArgoRequestError(500, 'Server error'),
        )
        .mockRejectedValueOnce(
          new ArgoRequestError(401, 'Unauthorized'),
        );

      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(10_000);

      expect(repository.get).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get).toHaveBeenCalledTimes(3);
    });
  });

  describe('disposal', () => {
    it('should stop polling after disposal', async (): Promise<void> => {
      monitor.start(activeWorkflow, onCompleted);

      await vi.advanceTimersByTimeAsync(0);

      monitor.dispose();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(repository.get).toHaveBeenCalledTimes(1);
      expect(onCompleted).not.toHaveBeenCalled();
    });

    it('should ignore responses received after disposal', async (): Promise<void> => {
      vi.mocked(repository.get).mockImplementation(
        () =>
          new Promise<Workflow>((resolve) => {
            setTimeout(() => {
              resolve(createWorkflow('Succeeded'));
            }, 8_000);
          }),
      );

      monitor.start(activeWorkflow, onCompleted);

      monitor.dispose();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(repository.get).toHaveBeenCalledTimes(1);
      expect(onCompleted).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
