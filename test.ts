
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

const ACTIVE_WORKFLOW: ActiveWorkflow = {
  name: 'gd-test-workflow',
  namespace: NAMESPACE,
};

/**
 * Creates a workflow with the specified phase.
 *
 * @param phase - Current workflow phase.
 * @returns Workflow fixture.
 */
function createWorkflow(
  phase: WorkflowPhase,
): Workflow {
  return {
    metadata: ACTIVE_WORKFLOW,
    status: { phase },
  };
}

describe('WorkflowMonitor', () => {
  let repository: WorkflowRepository;
  let monitor: WorkflowMonitor;

  const onCompleted = vi.fn<
    (workflow: Workflow) => Promise<void>
  >();

  const onError = vi.fn<
    (error: Error) => Promise<void>
  >();

  beforeEach((): void => {
    vi.useFakeTimers();

    onCompleted.mockReset();
    onCompleted.mockResolvedValue(undefined);

    onError.mockReset();
    onError.mockResolvedValue(undefined);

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

  /**
   * Starts monitoring with the default handlers.
   *
   * @returns Nothing.
   */
  function startMonitoring(): void {
    monitor.start(
      ACTIVE_WORKFLOW,
      onCompleted,
      onError,
    );
  }

  /**
   * Verifies exponential backoff and retry exhaustion.
   *
   * @param error - Expected monitoring error.
   * @returns Promise resolved after assertions.
   */
  async function expectRetryExhaustion(
    error: Error,
  ): Promise<void> {
    startMonitoring();

    await vi.advanceTimersByTimeAsync(0);

    expect(repository.get)
      .toHaveBeenCalledTimes(1);

    expect(onError).not.toHaveBeenCalled();

    // First retry after 10 seconds.
    await vi.advanceTimersByTimeAsync(9_999);

    expect(repository.get)
      .toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);

    expect(repository.get)
      .toHaveBeenCalledTimes(2);

    expect(onError).not.toHaveBeenCalled();

    // Second retry after 20 seconds.
    await vi.advanceTimersByTimeAsync(19_999);

    expect(repository.get)
      .toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);

    expect(repository.get)
      .toHaveBeenCalledTimes(3);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);

    expect(onCompleted).not.toHaveBeenCalled();

    // Monitoring must not continue.
    await vi.advanceTimersByTimeAsync(60_000);

    expect(repository.get)
      .toHaveBeenCalledTimes(3);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  }

  describe('polling', () => {
    it('should start polling immediately', async (): Promise<void> => {
      startMonitoring();

      await vi.advanceTimersByTimeAsync(0);

      expect(repository.get)
        .toHaveBeenCalledTimes(1);

      expect(repository.get)
        .toHaveBeenCalledWith(
          ACTIVE_WORKFLOW.name,
        );
    });

    it('should poll every five seconds after a response', async (): Promise<void> => {
      startMonitoring();

      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get)
        .toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get)
        .toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(3);
    });

    it('should not overlap polling requests', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockImplementation(
          () =>
            new Promise<Workflow>((resolve) => {
              setTimeout((): void => {
                resolve(
                  createWorkflow('Running'),
                );
              }, 8_000);
            }),
        );

      startMonitoring();

      await vi.advanceTimersByTimeAsync(8_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get)
        .toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get)
        .toHaveBeenCalledTimes(2);
    });

    it('should not start duplicate monitoring', async (): Promise<void> => {
      startMonitoring();
      startMonitoring();

      await vi.advanceTimersByTimeAsync(0);

      expect(repository.get)
        .toHaveBeenCalledTimes(1);
    });

    it('should reject monitoring of another workflow', (): void => {
      startMonitoring();

      expect(() => {
        monitor.start(
          {
            name: 'gd-another-workflow',
            namespace: NAMESPACE,
          },
          onCompleted,
          onError,
        );
      }).toThrow(
        'Another workflow is being monitored',
      );
    });
  });

  describe('terminal phases', () => {
    it.each([
      'Succeeded',
      'Failed',
      'Error',
    ] as const)(
      'should stop monitoring on terminal phase: %s',
      async (phase): Promise<void> => {
        const workflow = createWorkflow(phase);

        vi.mocked(repository.get)
          .mockResolvedValue(workflow);

        startMonitoring();

        await vi.advanceTimersByTimeAsync(0);

        expect(onCompleted)
          .toHaveBeenCalledTimes(1);

        expect(onCompleted)
          .toHaveBeenCalledWith(workflow);

        expect(onError)
          .not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(60_000);

        expect(repository.get)
          .toHaveBeenCalledTimes(1);

        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('should retry completion handling when cleanup fails', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockResolvedValue(
          createWorkflow('Succeeded'),
        );

      onCompleted.mockRejectedValueOnce(
        new Error('Storage clear failed'),
      );

      startMonitoring();

      await vi.advanceTimersByTimeAsync(0);

      expect(onCompleted)
        .toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_999);

      expect(onCompleted)
        .toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(onCompleted)
        .toHaveBeenCalledTimes(2);

      expect(onError)
        .not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(2);

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('exponential backoff', () => {
    it.each([
      400,
      401,
      403,
      404,
      409,
      422,
      428,
      429,
      500,
      502,
      503,
      504,
    ])(
      'should apply backoff and stop after three HTTP %s errors',
      async (statusCode): Promise<void> => {
        const error = new ArgoRequestError(
          statusCode,
          `HTTP ${statusCode}`,
        );

        vi.mocked(repository.get)
          .mockRejectedValue(error);

        await expectRetryExhaustion(error);
      },
    );

    it.each([
      new Error('Network error'),
      new Error('Request timeout'),
    ])(
      'should apply backoff to non-HTTP errors: %s',
      async (error): Promise<void> => {
        vi.mocked(repository.get)
          .mockRejectedValue(error);

        await expectRetryExhaustion(error);
      },
    );

    it('should count different consecutive errors together', async (): Promise<void> => {
      const lastError = new Error('Network error');

      vi.mocked(repository.get)
        .mockRejectedValueOnce(
          new ArgoRequestError(
            401,
            'Unauthorized',
          ),
        )
        .mockRejectedValueOnce(
          new ArgoRequestError(
            503,
            'Service Unavailable',
          ),
        )
        .mockRejectedValueOnce(lastError);

      await expectRetryExhaustion(lastError);
    });

    it('should reset backoff and failed attempts after success', async (): Promise<void> => {
      const error = new Error('Network error');

      vi.mocked(repository.get)
        .mockRejectedValueOnce(error)
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(
          createWorkflow('Running'),
        )
        .mockRejectedValueOnce(error)
        .mockRejectedValueOnce(error)
        .mockRejectedValueOnce(error);

      startMonitoring();

      // Two failures followed by success.
      await vi.advanceTimersByTimeAsync(30_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(3);

      expect(onError)
        .not.toHaveBeenCalled();

      // Polling interval must be reset to 5 seconds.
      await vi.advanceTimersByTimeAsync(4_999);

      expect(repository.get)
        .toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(1);

      expect(repository.get)
        .toHaveBeenCalledTimes(4);

      expect(onError)
        .not.toHaveBeenCalled();

      // First retry after the new failure.
      await vi.advanceTimersByTimeAsync(10_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(5);

      expect(onError)
        .not.toHaveBeenCalled();

      // Third consecutive failure.
      await vi.advanceTimersByTimeAsync(20_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(6);

      expect(onError)
        .toHaveBeenCalledTimes(1);

      expect(onError)
        .toHaveBeenCalledWith(error);

      expect(vi.getTimerCount()).toBe(0);
    });

    it('should normalize unknown errors', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockRejectedValue('Unexpected failure');

      startMonitoring();

      await vi.advanceTimersByTimeAsync(30_000);

      expect(onError)
        .toHaveBeenCalledTimes(1);

      expect(onError)
        .toHaveBeenCalledWith(
          new Error(
            'Unknown workflow monitoring error',
          ),
        );

      expect(vi.getTimerCount()).toBe(0);
    });

    it('should continue monitoring when error handling fails', async (): Promise<void> => {
      const error = new Error('Network error');

      vi.mocked(repository.get)
        .mockRejectedValue(error);

      onError.mockRejectedValueOnce(
        new Error('Storage clear failed'),
      );

      startMonitoring();

      await vi.advanceTimersByTimeAsync(30_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(3);

      expect(onError)
        .toHaveBeenCalledTimes(1);

      // Cleanup failed, so monitoring continues.
      await vi.advanceTimersByTimeAsync(20_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(4);

      expect(onError)
        .toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(4);

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('restart', () => {
    it('should reset polling state for a new monitoring session', async (): Promise<void> => {
      const error = new Error('Network error');

      vi.mocked(repository.get)
        .mockRejectedValue(error);

      startMonitoring();

      await vi.advanceTimersByTimeAsync(30_000);

      expect(onError)
        .toHaveBeenCalledTimes(1);

      expect(repository.get)
        .toHaveBeenCalledTimes(3);

      vi.mocked(repository.get)
        .mockResolvedValue(
          createWorkflow('Running'),
        );

      startMonitoring();

      await vi.advanceTimersByTimeAsync(0);

      expect(repository.get)
        .toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(5);

      expect(onError)
        .toHaveBeenCalledTimes(1);
    });
  });

  describe('disposal', () => {
    it('should stop polling after disposal', async (): Promise<void> => {
      startMonitoring();

      await vi.advanceTimersByTimeAsync(0);

      monitor.dispose();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(1);

      expect(onCompleted)
        .not.toHaveBeenCalled();

      expect(onError)
        .not.toHaveBeenCalled();

      expect(vi.getTimerCount()).toBe(0);
    });

    it('should ignore responses received after disposal', async (): Promise<void> => {
      vi.mocked(repository.get)
        .mockImplementation(
          () =>
            new Promise<Workflow>((resolve) => {
              setTimeout((): void => {
                resolve(
                  createWorkflow('Succeeded'),
                );
              }, 8_000);
            }),
        );

      startMonitoring();

      monitor.dispose();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(repository.get)
        .toHaveBeenCalledTimes(1);

      expect(onCompleted)
        .not.toHaveBeenCalled();

      expect(onError)
        .not.toHaveBeenCalled();

      expect(vi.getTimerCount()).toBe(0);
    });

    it('should reject monitoring after disposal', (): void => {
      monitor.dispose();

      expect(
        () => startMonitoring(),
      ).toThrow('Workflow monitor is disposed');

      expect(repository.get)
        .not.toHaveBeenCalled();
    });
  });
});
