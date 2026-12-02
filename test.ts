
describe('submission error handling', () => {
  it.each([401, 403])(
    'should release execution after HTTP %s',
    async (statusCode): Promise<void> => {
      const error = new ArgoRequestError(
        statusCode,
        `HTTP ${statusCode}`,
      );

      vi.mocked(repository.submit)
        .mockRejectedValue(error);

      const clearMock = vi.spyOn(storage, 'clear');

      await expect(
        service.run(TEMPLATE_NAME, {}),
      ).rejects.toBe(error);

      expect(clearMock).toHaveBeenCalledTimes(1);
      expect(guard.isLocked()).toBe(false);
      expect(storage.get()).toBeUndefined();
      expect(service.isRunning()).toBe(false);
      expect(monitor.start).not.toHaveBeenCalled();
    },
  );

  it.each([409, 500, 502, 503, 504])(
    'should preserve execution after HTTP %s',
    async (statusCode): Promise<void> => {
      const error = new ArgoRequestError(
        statusCode,
        `HTTP ${statusCode}`,
      );

      vi.mocked(repository.submit)
        .mockRejectedValue(error);

      const clearMock = vi.spyOn(storage, 'clear');

      await expect(
        service.run(TEMPLATE_NAME, {}),
      ).rejects.toBe(error);

      expect(clearMock).not.toHaveBeenCalled();
      expect(guard.isLocked()).toBe(true);
      expect(storage.get()).toBeDefined();
      expect(service.isRunning()).toBe(true);
      expect(monitor.start).toHaveBeenCalledTimes(1);
    },
  );

  it('should preserve execution after a network error', async (): Promise<void> => {
    const error = new Error('Network error');

    vi.mocked(repository.submit)
      .mockRejectedValue(error);

    await expect(
      service.run(TEMPLATE_NAME, {}),
    ).rejects.toBe(error);

    expect(guard.isLocked()).toBe(true);
    expect(storage.get()).toBeDefined();
    expect(service.isRunning()).toBe(true);
    expect(monitor.start).toHaveBeenCalledTimes(1);
  });

  it('should preserve lock when storage cleanup fails', async (): Promise<void> => {
    vi.mocked(repository.submit).mockRejectedValue(
      new ArgoRequestError(401, 'Unauthorized'),
    );

    vi.spyOn(storage, 'clear').mockRejectedValue(
      new Error('Storage clear failed'),
    );

    await expect(
      service.run(TEMPLATE_NAME, {}),
    ).rejects.toThrow('Storage clear failed');

    expect(guard.isLocked()).toBe(true);
    expect(storage.get()).toBeDefined();
    expect(service.isRunning()).toBe(true);
    expect(monitor.start).not.toHaveBeenCalled();
  });
});
