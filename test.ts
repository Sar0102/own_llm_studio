
import type { Memento } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ArgoClient } from '../argo-client';
import { WorkflowExecutionGuard } from './workflow-execution-guard';
import { WorkflowExecutionStorage } from './workflow-execution-storage';
import { WorkflowRepository } from './workflow-repository';
import { WorkflowService } from './workflow-service';
import type { Workflow } from './workflow.types';

const NAMESPACE = 'getdocs-prod';
const TEMPLATE_NAME = 'build-doc';

describe('WorkflowService', () => {
  let repository: WorkflowRepository;
  let guard: WorkflowExecutionGuard;
  let storage: WorkflowExecutionStorage;
  let service: WorkflowService;

  const workflow: Workflow = {
    metadata: {
      name: 'gd-test-workflow',
      namespace: NAMESPACE,
    },
  };

  beforeEach((): void => {
    const client = new ArgoClient(
      {
        serverUrl: 'https://argo.example.com/argowf',
        namespace: NAMESPACE,
      },
      {
        getValidAccessToken: vi.fn()
          .mockResolvedValue('test-token'),
      },
    );

    const memento: Memento = {
      get: vi.fn(),
      update: vi.fn().mockResolvedValue(undefined),
      keys: vi.fn().mockReturnValue([]),
    };

    repository = new WorkflowRepository(client, NAMESPACE);
    guard = new WorkflowExecutionGuard();
    storage = new WorkflowExecutionStorage(memento);

    vi.spyOn(repository, 'submit')
      .mockResolvedValue(workflow);

    service = new WorkflowService(
      repository,
      guard,
      storage,
      NAMESPACE,
    );
  });

  it('should submit a workflow', async (): Promise<void> => {
    const parameters = { branch: 'main' };

    const result = await service.run(
      TEMPLATE_NAME,
      parameters,
    );

    expect(result).toEqual(workflow);

    expect(repository.submit).toHaveBeenCalledWith(
      TEMPLATE_NAME,
      parameters,
      expect.stringMatching(/^gd-/),
    );

    expect(guard.isLocked()).toBe(true);
  });

  it('should persist workflow before submission', async (): Promise<void> => {
    const saveMock = vi.spyOn(storage, 'save');

    await service.run(TEMPLATE_NAME, {});

    expect(saveMock).toHaveBeenCalledTimes(1);

    const [activeWorkflow] = saveMock.mock.calls[0]!;

    expect(repository.submit).toHaveBeenCalledWith(
      TEMPLATE_NAME,
      {},
      activeWorkflow.name,
    );

    expect(saveMock.mock.invocationCallOrder[0])
      .toBeLessThan(
        vi.mocked(repository.submit).mock.invocationCallOrder[0]!,
      );
  });

  it('should reject an already locked execution', async (): Promise<void> => {
    guard.tryAcquire();

    await expect(
      service.run(TEMPLATE_NAME, {}),
    ).rejects.toThrow(
      'Another workflow is already active',
    );

    expect(repository.submit).not.toHaveBeenCalled();
  });

  it('should reject execution when stored workflow exists', async (): Promise<void> => {
    vi.spyOn(storage, 'get').mockReturnValue({
      name: 'existing-workflow',
      namespace: NAMESPACE,
    });

    await expect(
      service.run(TEMPLATE_NAME, {}),
    ).rejects.toThrow(
      'Another workflow is already active',
    );

    expect(repository.submit).not.toHaveBeenCalled();
  });

  it('should prevent parallel submissions', async (): Promise<void> => {
    const results = await Promise.allSettled([
      service.run(TEMPLATE_NAME, {}),
      service.run(TEMPLATE_NAME, {}),
    ]);

    expect(
      results.filter(
        (result) => result.status === 'fulfilled',
      ),
    ).toHaveLength(1);

    expect(repository.submit).toHaveBeenCalledTimes(1);
  });

  it('should release lock when persistence fails', async (): Promise<void> => {
    const error = new Error('Storage write failed');

    vi.spyOn(storage, 'save').mockRejectedValue(error);

    await expect(
      service.run(TEMPLATE_NAME, {}),
    ).rejects.toBe(error);

    expect(guard.isLocked()).toBe(false);
    expect(repository.submit).not.toHaveBeenCalled();
  });

  it('should preserve lock when submission fails', async (): Promise<void> => {
    const error = new Error('Network error');

    vi.mocked(repository.submit).mockRejectedValue(error);

    const clearMock = vi.spyOn(storage, 'clear');

    await expect(
      service.run(TEMPLATE_NAME, {}),
    ).rejects.toBe(error);

    expect(guard.isLocked()).toBe(true);
    expect(clearMock).not.toHaveBeenCalled();
  });

  it('should report inactive execution initially', (): void => {
    expect(service.isRunning()).toBe(false);
  });

  it('should report locked execution', (): void => {
    guard.tryAcquire();

    expect(service.isRunning()).toBe(true);
  });

  it('should report stored execution', (): void => {
    vi.spyOn(storage, 'get').mockReturnValue({
      name: 'existing-workflow',
      namespace: NAMESPACE,
    });

    expect(service.isRunning()).toBe(true);
  });
});
