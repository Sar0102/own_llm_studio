
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import type { Memento } from 'vscode';

import { ArgoClient } from '../../argo-client';
import { ArgoRequestError } from '../../argo-request-error';
import { WorkflowRepository } from '../repositories/workflow-repository';
import { WorkflowExecutionGuard } from '../workflow-execution-guard';
import { WorkflowExecutionStorage } from '../workflow-execution-storage';
import type {
  ActiveWorkflow,
  Workflow,
} from '../workflow.types';
import { WorkflowMonitor } from './workflow-monitor';
import { WorkflowService } from './workflow-service';

const NAMESPACE = 'getdocs-prod';
const TEMPLATE_NAME = 'build-doc';

const PARAMETERS: Readonly<Record<string, string>> = {
  branch: 'main',
};

const EXISTING_WORKFLOW: ActiveWorkflow = {
  name: 'gd-existing-workflow',
  namespace: NAMESPACE,
};

/**
 * Creates an in-memory implementation of VS Code Memento.
 *
 * @returns In-memory storage.
 */
function createMemento(): Memento {
  const values = new Map<string, unknown>();

  function get<T>(key: string): T | undefined;
  function get<T>(key: string, defaultValue: T): T;

  /**
   * Retrieves a stored value.
   *
   * @param key - Storage key.
   * @param defaultValue - Optional fallback value.
   * @returns Stored or default value.
   */
  function get<T>(
    key: string,
    defaultValue?: T,
  ): T | undefined {
    return values.has(key)
      ? (values.get(key) as T)
      : defaultValue;
  }

  return {
    get,

    keys: (): readonly string[] => [
      ...values.keys(),
    ],

    update: async (
      key: string,
      value: unknown,
    ): Promise<void> => {
      if (value === undefined) {
        values.delete(key);
      } else {
        values.set(key, value);
      }
    },
  };
}

describe('WorkflowService', () => {
  let repository: WorkflowRepository;
  let guard: WorkflowExecutionGuard;
  let storage: WorkflowExecutionStorage;
  let monitor: WorkflowMonitor;
  let service: WorkflowService;

  const notifyError = vi.fn<
    (message: string) => void
  >();

  beforeEach((): void => {
    notifyError.mockReset();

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

    guard = new WorkflowExecutionGuard();

    storage = new WorkflowExecutionStorage(
      createMemento(),
    );

    monitor = new WorkflowMonitor(repository);

    vi.spyOn(repository, 'submit')
      .mockImplementation(
        async (
          _templateName,
          _parameters,
          workflowName,
        ): Promise<Workflow> => ({
          metadata: {
            name: workflowName,
            namespace: NAMESPACE,
          },
          status: {
            phase: 'Pending',
          },
        }),
      );

    vi.spyOn(monitor, 'start')
      .mockImplementation((): void => undefined);

    service = new WorkflowService(
      repository,
      guard,
      storage,
      NAMESPACE,
      monitor,
      notifyError,
    );
  });

  afterEach((): void => {
    monitor.dispose();

    vi.restoreAllMocks();
  });

  /**
   * Returns the arguments of the first monitoring invocation.
   *
   * @returns Active workflow and monitoring callbacks.
   * @throws Error when monitoring has not started.
   */
  function getMonitoringCall(): Parameters<
    WorkflowMonitor['start']
  > {
    const call =
      vi.mocked(monitor.start).mock.calls[0];

    if (!call) {
      throw new Error('Monitor has not started');
    }

    return call;
  }

  /**
   * Verifies that execution state is released.
   *
   * @returns Nothing.
   */
  function expectReleased(): void {
    expect(storage.get()).toBeUndefined();
    expect(guard.isLocked()).toBe(false);
    expect(service.isRunning()).toBe(false);
  }

  /**
   * Verifies that execution state remains active.
   *
   * @returns Nothing.
   */
  function expectLocked(): void {
    expect(storage.get()).toBeDefined();
    expect(guard.isLocked()).toBe(true);
    expect(service.isRunning()).toBe(true);
  }

  describe('run', () => {
    it('should submit a workflow and start monitoring', async (): Promise<void> => {
      const workflow = await service.run(
        TEMPLATE_NAME,
        PARAMETERS,
      );

      expect(storage.get()).toEqual({
        name: expect.stringMatching(/^gd-/),
        namespace: NAMESPACE,
      });

      expect(workflow.metadata).toEqual(
        storage.get(),
      );

      expect(repository.submit)
        .toHaveBeenCalledWith(
          TEMPLATE_NAME,
          PARAMETERS,
          workflow.metadata.name,
        );

      expect(monitor.start)
        .toHaveBeenCalledTimes(1);

      expect(monitor.start)
        .toHaveBeenCalledWith(
          storage.get(),
          expect.any(Function),
          expect.any(Function),
        );

      expectLocked();
    });

    it('should persist active workflow before submission', async (): Promise<void> => {
      vi.mocked(repository.submit)
        .mockImplementationOnce(
          async (
            _templateName,
            _parameters,
            workflowName,
          ): Promise<Workflow> => {
            expect(storage.get()).toEqual({
              name: workflowName,
              namespace: NAMESPACE,
            });

            expect(monitor.start)
              .not.toHaveBeenCalled();

            return {
              metadata: {
                name: workflowName,
                namespace: NAMESPACE,
              },
            };
          },
        );

      await service.run(
        TEMPLATE_NAME,
        PARAMETERS,
      );
    });

    it('should reject execution when a workflow is stored', async (): Promise<void> => {
      await storage.save(EXISTING_WORKFLOW);

      await expect(
        service.run(TEMPLATE_NAME, PARAMETERS),
      ).rejects.toThrow(
        'Another workflow is already active',
      );

      expect(repository.submit)
        .not.toHaveBeenCalled();

      expect(monitor.start)
        .not.toHaveBeenCalled();
    });

    it('should reject execution when the guard is locked', async (): Promise<void> => {
      guard.tryAcquire();

      await expect(
        service.run(TEMPLATE_NAME, PARAMETERS),
      ).rejects.toThrow(
        'Another workflow is already active',
      );

      expect(repository.submit)
        .not.toHaveBeenCalled();

      expect(storage.get()).toBeUndefined();
    });

    it('should allow only one concurrent submission', async (): Promise<void> => {
      const results = await Promise.allSettled([
        service.run(TEMPLATE_NAME, PARAMETERS),
        service.run(TEMPLATE_NAME, PARAMETERS),
      ]);

      const fulfilled = results.filter(
        (result) => result.status === 'fulfilled',
      );

      const rejected = results.filter(
        (result) => result.status === 'rejected',
      );

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      expect(repository.submit)
        .toHaveBeenCalledTimes(1);

      expect(monitor.start)
        .toHaveBeenCalledTimes(1);
    });

    it('should release guard when storage save fails', async (): Promise<void> => {
      vi.spyOn(storage, 'save')
        .mockRejectedValueOnce(
          new Error('Storage save failed'),
        );

      await expect(
        service.run(TEMPLATE_NAME, PARAMETERS),
      ).rejects.toThrow('Storage save failed');

      expectReleased();

      expect(repository.submit)
        .not.toHaveBeenCalled();

      expect(monitor.start)
        .not.toHaveBeenCalled();
    });

    it('should preserve execution when monitoring fails to start', async (): Promise<void> => {
      vi.mocked(monitor.start)
        .mockImplementationOnce((): never => {
          throw new Error('Monitor start failed');
        });

      const workflow = await service.run(
        TEMPLATE_NAME,
        PARAMETERS,
      );

      expect(storage.get()).toEqual(
        workflow.metadata,
      );

      expectLocked();
    });
  });

  describe('submission error handling', () => {
    it.each([
      400,
      401,
      403,
      422,
      428,
    ])(
      'should release execution after HTTP %s submission rejection',
      async (statusCode): Promise<void> => {
        const error = new ArgoRequestError(
          statusCode,
          `HTTP ${statusCode}`,
        );

        vi.mocked(repository.submit)
          .mockRejectedValueOnce(error);

        const clearMock = vi.spyOn(
          storage,
          'clear',
        );

        await expect(
          service.run(TEMPLATE_NAME, PARAMETERS),
        ).rejects.toBe(error);

        expect(clearMock)
          .toHaveBeenCalledTimes(1);

        expectReleased();

        expect(monitor.start)
          .not.toHaveBeenCalled();
      },
    );

    it.each([
      409,
      500,
      502,
      503,
      504,
    ])(
      'should preserve execution after ambiguous HTTP %s submission error',
      async (statusCode): Promise<void> => {
        const error = new ArgoRequestError(
          statusCode,
          `HTTP ${statusCode}`,
        );

        vi.mocked(repository.submit)
          .mockRejectedValueOnce(error);

        const clearMock = vi.spyOn(
          storage,
          'clear',
        );

        await expect(
          service.run(TEMPLATE_NAME, PARAMETERS),
        ).rejects.toBe(error);

        expect(clearMock)
          .not.toHaveBeenCalled();

        expectLocked();

        expect(monitor.start)
          .toHaveBeenCalledTimes(1);

        expect(monitor.start)
          .toHaveBeenCalledWith(
            storage.get(),
            expect.any(Function),
            expect.any(Function),
          );
      },
    );

    it('should preserve execution after a network submission error', async (): Promise<void> => {
      const error = new Error('Network error');

      vi.mocked(repository.submit)
        .mockRejectedValueOnce(error);

      await expect(
        service.run(TEMPLATE_NAME, PARAMETERS),
      ).rejects.toBe(error);

      expectLocked();

      expect(monitor.start)
        .toHaveBeenCalledTimes(1);
    });

    it('should preserve execution when rejection cleanup fails', async (): Promise<void> => {
      vi.mocked(repository.submit)
        .mockRejectedValueOnce(
          new ArgoRequestError(
            401,
            'Unauthorized',
          ),
        );

      vi.spyOn(storage, 'clear')
        .mockRejectedValueOnce(
          new Error('Storage clear failed'),
        );

      await expect(
        service.run(TEMPLATE_NAME, PARAMETERS),
      ).rejects.toThrow('Storage clear failed');

      expectLocked();

      expect(monitor.start)
        .not.toHaveBeenCalled();
    });
  });

  describe('restore', () => {
    it('should not restore without a stored workflow', (): void => {
      service.restore();

      expectReleased();

      expect(monitor.start)
        .not.toHaveBeenCalled();
    });

    it('should restore monitoring for a stored workflow', async (): Promise<void> => {
      await storage.save(EXISTING_WORKFLOW);

      service.restore();

      expectLocked();

      expect(monitor.start)
        .toHaveBeenCalledWith(
          EXISTING_WORKFLOW,
          expect.any(Function),
          expect.any(Function),
        );

      expect(repository.submit)
        .not.toHaveBeenCalled();
    });

    it('should not restore monitoring twice', async (): Promise<void> => {
      await storage.save(EXISTING_WORKFLOW);

      service.restore();
      service.restore();

      expect(monitor.start)
        .toHaveBeenCalledTimes(1);
    });

    it('should reject a stored workflow from another namespace', async (): Promise<void> => {
      await storage.save({
        name: 'gd-existing-workflow',
        namespace: 'another-namespace',
      });

      expect(
        () => service.restore(),
      ).toThrow(
        'Stored workflow namespace mismatch',
      );

      expect(guard.isLocked()).toBe(false);
      expect(storage.get()).toBeDefined();

      expect(monitor.start)
        .not.toHaveBeenCalled();
    });

    it('should release guard when restoration fails', async (): Promise<void> => {
      await storage.save(EXISTING_WORKFLOW);

      vi.mocked(monitor.start)
        .mockImplementationOnce((): never => {
          throw new Error('Monitor start failed');
        });

      expect(
        () => service.restore(),
      ).toThrow('Monitor start failed');

      expect(guard.isLocked()).toBe(false);

      expect(storage.get()).toEqual(
        EXISTING_WORKFLOW,
      );

      expect(service.isRunning()).toBe(true);
    });
  });

  describe('workflow completion', () => {
    it.each([
      'Succeeded',
      'Failed',
      'Error',
    ] as const)(
      'should release execution after phase %s',
      async (phase): Promise<void> => {
        const workflow = await service.run(
          TEMPLATE_NAME,
          PARAMETERS,
        );

        const [, onCompleted] =
          getMonitoringCall();

        const clearMock = vi.spyOn(
          storage,
          'clear',
        );

        await onCompleted({
          ...workflow,
          status: { phase },
        });

        expect(clearMock)
          .toHaveBeenCalledTimes(1);

        expectReleased();

        expect(notifyError)
          .not.toHaveBeenCalled();
      },
    );

    it('should preserve execution when completion cleanup fails', async (): Promise<void> => {
      const workflow = await service.run(
        TEMPLATE_NAME,
        PARAMETERS,
      );

      vi.spyOn(storage, 'clear')
        .mockRejectedValueOnce(
          new Error('Storage clear failed'),
        );

      const [, onCompleted] =
        getMonitoringCall();

      await expect(
        onCompleted({
          ...workflow,
          status: {
            phase: 'Succeeded',
          },
        }),
      ).rejects.toThrow(
        'Storage clear failed',
      );

      expectLocked();
    });
  });

  describe('monitoring failure', () => {
    it.each([
      new ArgoRequestError(
        404,
        'Not Found',
      ),
      new ArgoRequestError(
        503,
        'Service Unavailable',
      ),
      new Error('Network error'),
    ])(
      'should release execution and notify after retry exhaustion: %s',
      async (error): Promise<void> => {
        await service.run(
          TEMPLATE_NAME,
          PARAMETERS,
        );

        const [, , onError] =
          getMonitoringCall();

        const clearMock = vi.spyOn(
          storage,
          'clear',
        );

        await onError(error);

        expect(clearMock)
          .toHaveBeenCalledTimes(1);

        expectReleased();

        expect(notifyError)
          .toHaveBeenCalledTimes(1);

        expect(notifyError)
          .toHaveBeenCalledWith(
            `Workflow monitoring stopped: ${error.message}`,
          );
      },
    );

    it('should release restored execution after retry exhaustion', async (): Promise<void> => {
      await storage.save(EXISTING_WORKFLOW);

      service.restore();

      const [, , onError] =
        getMonitoringCall();

      await onError(
        new Error('Network error'),
      );

      expectReleased();

      expect(notifyError)
        .toHaveBeenCalledTimes(1);

      expect(repository.submit)
        .not.toHaveBeenCalled();
    });

    it('should preserve execution when failure cleanup fails and release on retry', async (): Promise<void> => {
      await service.run(
        TEMPLATE_NAME,
        PARAMETERS,
      );

      const [, , onError] =
        getMonitoringCall();

      const error = new Error('Network error');

      vi.spyOn(storage, 'clear')
        .mockRejectedValueOnce(
          new Error('Storage clear failed'),
        );

      await expect(
        onError(error),
      ).rejects.toThrow(
        'Storage clear failed',
      );

      expectLocked();

      expect(notifyError)
        .not.toHaveBeenCalled();

      await onError(error);

      expectReleased();

      expect(notifyError)
        .toHaveBeenCalledTimes(1);
    });
  });

  describe('isRunning', () => {
    it('should return false without active execution', (): void => {
      expect(service.isRunning()).toBe(false);
    });

    it('should return true when the guard is locked', (): void => {
      guard.tryAcquire();

      expect(service.isRunning()).toBe(true);
    });

    it('should return true when a workflow is stored', async (): Promise<void> => {
      await storage.save(EXISTING_WORKFLOW);

      expect(guard.isLocked()).toBe(false);
      expect(service.isRunning()).toBe(true);
    });
  });
});
