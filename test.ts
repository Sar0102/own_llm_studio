
describe('ArgoClient authentication recovery', () => {
  let client: ArgoClient;

  const tokenProvider = {
    getValidAccessToken: vi.fn<
      (rejectedAccessToken?: string) =>
        Promise<string | undefined>
    >(),
  };

  const fetchMock = vi.fn<typeof fetch>();

  beforeEach((): void => {
    tokenProvider.getValidAccessToken.mockReset();
    fetchMock.mockReset();

    tokenProvider.getValidAccessToken
      .mockResolvedValue('access-token');

    vi.stubGlobal('fetch', fetchMock);

    client = new ArgoClient(
      {
        serverUrl: 'https://argo.example.com',
        namespace: 'getdocs-prod',
      },
      tokenProvider,
    );
  });

  afterEach((): void => {
    vi.unstubAllGlobals();
  });

  it('should refresh token and retry GET after HTTP 401', async (): Promise<void> => {
    tokenProvider.getValidAccessToken
      .mockResolvedValueOnce('old-token')
      .mockResolvedValueOnce('new-token');

    fetchMock
      .mockResolvedValueOnce(
        new Response(null, { status: 401 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
        }),
      );

    const result = await client.get<{ items: unknown[] }>(
      '/api/v1/workflows/getdocs-prod',
    );

    expect(result).toEqual({ items: [] });

    expect(tokenProvider.getValidAccessToken)
      .toHaveBeenCalledTimes(2);

    expect(tokenProvider.getValidAccessToken)
      .toHaveBeenNthCalledWith(2, 'old-token');

    expect(fetchMock).toHaveBeenCalledTimes(2);

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer new-token',
        }),
      }),
    );
  });

  it('should not retry GET more than once', async (): Promise<void> => {
    tokenProvider.getValidAccessToken
      .mockResolvedValueOnce('old-token')
      .mockResolvedValueOnce('new-token');

    fetchMock.mockImplementation(
      async (): Promise<Response> =>
        new Response(null, { status: 401 }),
    );

    await expect(
      client.get('/api/v1/workflows/getdocs-prod'),
    ).rejects.toMatchObject({
      statusCode: 401,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    expect(tokenProvider.getValidAccessToken)
      .toHaveBeenCalledTimes(2);
  });

  it('should not retry POST after HTTP 401', async (): Promise<void> => {
    tokenProvider.getValidAccessToken
      .mockResolvedValueOnce('old-token')
      .mockResolvedValueOnce('new-token');

    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 401 }),
    );

    await expect(
      client.post(
        '/api/v1/workflows/getdocs-prod/submit',
        {},
      ),
    ).rejects.toMatchObject({
      statusCode: 401,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(tokenProvider.getValidAccessToken)
      .toHaveBeenNthCalledWith(2, 'old-token');
  });

  it.each([undefined, 'old-token'])(
    'should not retry with an unavailable or unchanged token: %s',
    async (refreshedToken): Promise<void> => {
      tokenProvider.getValidAccessToken
        .mockResolvedValueOnce('old-token')
        .mockResolvedValueOnce(refreshedToken);

      fetchMock.mockResolvedValueOnce(
        new Response(null, { status: 401 }),
      );

      await expect(
        client.get('/api/v1/workflows/getdocs-prod'),
      ).rejects.toMatchObject({
        statusCode: 401,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('should not send a request without an access token', async (): Promise<void> => {
    tokenProvider.getValidAccessToken
      .mockResolvedValue(undefined);

    await expect(
      client.get('/api/v1/workflows/getdocs-prod'),
    ).rejects.toMatchObject({
      statusCode: 401,
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('should propagate token refresh errors', async (): Promise<void> => {
    const refreshError = new Error('Token refresh failed');

    tokenProvider.getValidAccessToken
      .mockResolvedValueOnce('old-token')
      .mockRejectedValueOnce(refreshError);

    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 401 }),
    );

    await expect(
      client.get('/api/v1/workflows/getdocs-prod'),
    ).rejects.toBe(refreshError);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404, 429, 500, 503])(
    'should not refresh token after HTTP %s',
    async (statusCode): Promise<void> => {
      fetchMock.mockResolvedValueOnce(
        new Response(null, { status: statusCode }),
      );

      await expect(
        client.get('/api/v1/workflows/getdocs-prod'),
      ).rejects.toMatchObject({
        statusCode,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);

      expect(tokenProvider.getValidAccessToken)
        .toHaveBeenCalledTimes(1);
    },
  );
});
