
describe('execution state', () => {
  it('should return initial execution state', (): void => {
    expect(service.getState()).toEqual({
      isRunning: false,
    });
  });

  it('should publish locked state before submission', async (): Promise<void> => {
    const listener = vi.fn<
      (state: WorkflowExecutionState) => void
    >();

    service.onStateChanged(listener);

    await service.run(TEMPLATE_NAME, PARAMETERS);

    expect(listener).toHaveBeenNthCalledWith(1, {
      isRunning: true,
    });
  });

  it('should store and publish submitted workflow', async (): Promise<void> => {
    const listener = vi.fn<
      (state: WorkflowExecutionState) => void
    >();

    service.onStateChanged(listener);

    const workflow = await service.run(
      TEMPLATE_NAME,
      PARAMETERS,
    );

    const expectedState: WorkflowExecutionState = {
      isRunning: true,
      workflow,
    };

    expect(service.getState()).toEqual(expectedState);

    expect(listener)
      .toHaveBeenLastCalledWith(expectedState);
  });

  it('should publish updated workflow state', async (): Promise<void> => {
    const workflow = await service.run(
      TEMPLATE_NAME,
      PARAMETERS,
    );

    const listener = vi.fn<
      (state: WorkflowExecutionState) => void
    >();

    service.onStateChanged(listener);

    const updatedWorkflow: Workflow = {
      ...workflow,
      status: {
        phase: 'Running',
      },
    };

    const { onUpdated } = getMonitoringHandlers();

    if (!onUpdated) {
      throw new Error('Update handler is not registered');
    }

    onUpdated(updatedWorkflow);

    const expectedState: WorkflowExecutionState = {
      isRunning: true,
      workflow: updatedWorkflow,
    };

    expect(service.getState()).toEqual(expectedState);

    expect(listener)
      .toHaveBeenLastCalledWith(expectedState);
  });

  it.each([
    'Succeeded',
    'Failed',
    'Error',
  ] as const)(
    'should publish released state after phase %s',
    async (phase): Promise<void> => {
      const workflow = await service.run(
        TEMPLATE_NAME,
        PARAMETERS,
      );

      const listener = vi.fn<
        (state: WorkflowExecutionState) => void
      >();

      service.onStateChanged(listener);

      const completedWorkflow: Workflow = {
        ...workflow,
        status: { phase },
      };

      const { onCompleted } = getMonitoringHandlers();

      await onCompleted(completedWorkflow);

      const expectedState: WorkflowExecutionState = {
        isRunning: false,
        workflow: completedWorkflow,
      };

      expect(service.getState()).toEqual(expectedState);

      expect(listener)
        .toHaveBeenLastCalledWith(expectedState);

      expectReleased();
    },
  );

  it('should publish monitoring error and release execution', async (): Promise<void> => {
    const workflow = await service.run(
      TEMPLATE_NAME,
      PARAMETERS,
    );

    const listener = vi.fn<
      (state: WorkflowExecutionState) => void
    >();

    service.onStateChanged(listener);

    const { onError } = getMonitoringHandlers();

    await onError(new Error('Network error'));

    const expectedState: WorkflowExecutionState = {
      isRunning: false,
      workflow,
      error: 'Workflow monitoring stopped: Network error',
    };

    expect(service.getState()).toEqual(expectedState);

    expect(listener)
      .toHaveBeenLastCalledWith(expectedState);

    expectReleased();
  });

  it('should preserve locked state when cleanup fails', async (): Promise<void> => {
    await service.run(TEMPLATE_NAME, PARAMETERS);

    vi.spyOn(storage, 'clear')
      .mockRejectedValueOnce(
        new Error('Storage clear failed'),
      );

    const { onError } = getMonitoringHandlers();

    await expect(
      onError(new Error('Network error')),
    ).rejects.toThrow('Storage clear failed');

    expect(service.getState()).toMatchObject({
      isRunning: true,
      error: 'Workflow monitoring stopped: Network error',
    });

    expectLocked();
  });

  it('should reset previous state before a new execution', async (): Promise<void> => {
    await service.run(TEMPLATE_NAME, PARAMETERS);

    const { onError } = getMonitoringHandlers();

    await onError(new Error('Network error'));

    const listener = vi.fn<
      (state: WorkflowExecutionState) => void
    >();

    service.onStateChanged(listener);

    await service.run(TEMPLATE_NAME, PARAMETERS);

    expect(listener).toHaveBeenNthCalledWith(1, {
      isRunning: true,
    });

    expect(service.getState().error).toBeUndefined();
  });

  it('should publish locked state during restoration', async (): Promise<void> => {
    await storage.save(EXISTING_WORKFLOW);

    const listener = vi.fn<
      (state: WorkflowExecutionState) => void
    >();

    service.onStateChanged(listener);

    service.restore();

    expect(service.getState()).toEqual({
      isRunning: true,
    });

    expect(listener).toHaveBeenLastCalledWith({
      isRunning: true,
    });
  });
});






describe('workflow updates', () => {
  it('should publish every successful update', async (): Promise<void> => {
    const pending = createWorkflow('Pending');
    const running = createWorkflow('Running');

    vi.mocked(repository.get)
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(running);

    startMonitoring();

    await vi.advanceTimersByTimeAsync(0);

    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(onUpdated).toHaveBeenCalledWith(pending);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(onUpdated).toHaveBeenCalledTimes(2);
    expect(onUpdated).toHaveBeenLastCalledWith(running);
  });

  it('should publish terminal workflow state', async (): Promise<void> => {
    const workflow = createWorkflow('Succeeded');

    vi.mocked(repository.get)
      .mockResolvedValue(workflow);

    startMonitoring();

    await vi.advanceTimersByTimeAsync(0);

    expect(onUpdated).toHaveBeenCalledWith(workflow);
    expect(onCompleted).toHaveBeenCalledWith(workflow);

    expect(vi.getTimerCount()).toBe(0);
  });

  it('should not publish updates after request failure', async (): Promise<void> => {
    vi.mocked(repository.get)
      .mockRejectedValue(new Error('Network error'));

    startMonitoring();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(onUpdated).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('should continue monitoring when update handler fails', async (): Promise<void> => {
    onUpdated.mockImplementationOnce((): never => {
      throw new Error('Update handler failed');
    });

    startMonitoring();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(repository.get).toHaveBeenCalledTimes(2);
    expect(onUpdated).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it('should not publish updates after disposal', async (): Promise<void> => {
    startMonitoring();

    monitor.dispose();

    await vi.advanceTimersByTimeAsync(0);

    expect(onUpdated).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
