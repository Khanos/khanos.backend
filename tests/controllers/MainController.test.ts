import os from 'node:os';
import request from 'supertest';
import { routes } from '../../src/api/routes/docs.ts';
import { appFor, authorization, config } from '../helpers/app.ts';
const server = appFor();

describe('.index', () => {
  it('should return the structured API documentation catalog as JSON', async () => {
    const res = await request(server).get('/api/');
    expect(res.statusCode).toEqual(200);
    expect(Array.isArray(res.body)).toBe(true);
    // The catalog is grouped by feature area.
    const labels = res.body.map((group) => group.label);
    expect(labels).toContain('GitHub');
    expect(labels).toContain('URL Shortener');
    expect(labels).not.toContain('Gemini');
    expect(res.body.flatMap((group) => group.endpoints).map((endpoint) => endpoint.path)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^\/api\/gemini/)]),
    );
  });

  it('should return service metadata and endpoint catalog as JSON at GET /', async () => {
    const res = await request(server).get('/').set('Origin', 'https://khanos.dev');
    expect(res.statusCode).toEqual(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.body).toEqual({
      service: 'khanos.backend',
      version: expect.any(String),
      endpoints: routes,
    });
  });

  it.each(['/api/gemini', '/api/gemini/getFromText?prompt=test', '/api/gemini/getChatFromText/test'])(
    'should return 410 JSON for retired Google endpoint %s',
    async (path) => {
      const res = await request(server).get(path);
      expect(res.statusCode).toBe(410);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.body).toEqual({ error: 'Google Gemini API has been retired.' });
    },
  );

  it('should reject retired image generation without accepting an upload', async () => {
    const res = await request(server)
      .post('/api/gemini/getFromImage')
      .field('prompt', 'test')
      .attach('image', Buffer.from('retired upload'), {
        filename: 'retired.png',
        contentType: 'image/png',
      });
    expect(res.statusCode).toBe(410);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body).toEqual({ error: 'Google Gemini API has been retired.' });
  });
});

it('serves JSON catalog and blog assets from another working directory', async () => {
  const previous = process.cwd();
  try {
    process.chdir(os.tmpdir());
    const first = await request(server).get('/');
    const second = await request(server).get('/');
    expect(first.status).toBe(200);
    expect(second.body).toEqual(first.body);
    const asset = await request(server).get('/blog-assets/images/from-panic-to-production.jpeg');
    expect(asset.status).toBe(200);
    expect(asset.headers['cross-origin-resource-policy']).toBe('cross-origin');
  } finally {
    process.chdir(previous);
  }
});

it('exercises every documented method/path against the actual composed app', async () => {
  const record = { original_url: 'https://example.com', short_url: 123 };
  const admissionToken = 'test-admission-credential-0000000000000000000';
  const app = appFor({
    config: { ...config, admissionToken },
    isReady: () => true,
    urlService: {
      create: async () => record,
      getUrl: async () => record,
      deleteShortUrl: async () => record,
      getUrlList: async () => ({ error: false, data: [] }),
    },
    blogService: {
      list: async () => ({ data: [], pagination: {} }),
      listAdmin: async () => ({ data: [], pagination: {} }),
      getAdmin: async () => ({ id: '000000000000000000000001', content: 'Draft' }),
      get: async () => ({ slug: 'en/test' }),
      create: async () => ({ id: '000000000000000000000001' }),
      update: async () => ({}),
      delete: async () => ({}),
    },
    githubService: {
      getCommitsByWord: async () => ({ items: [], total_count: 0, incomplete_results: false }),
      getCommitsByRepoAndOwner: async () => [],
    },
  });
  const values = {
    slug: 'en%2Ftest',
    id: '000000000000000000000001',
    word: 'test',
    owner: 'khanos',
    repo: 'backend',
    short_url: '123',
  };
  for (const endpoint of routes.flatMap((group) => group.endpoints)) {
    const path = endpoint.path.replace(/:(word|owner|repo|short_url|slug|id)/g, (match, key) => values[key]);
    const admission = endpoint.path === '/api/admission';
    const response = await request(app)
      [endpoint.method.toLowerCase()](path)
      .set('Authorization', admission ? `Bearer ${admissionToken}` : authorization)
      .send(
        admission
          ? { kind: 'resolver', clientIp: '192.0.2.1', environment: 'production' }
          : { original_url: record.original_url },
      );
    expect({ method: endpoint.method, path, status: response.status }).toEqual({
      method: endpoint.method,
      path,
      status: admission ? 204 : endpoint.method === 'POST' && endpoint.path === '/api/blog' ? 201 : 200,
    });
    expect(endpoint.responses.some((item) => item.status === response.status)).toBe(true);
  }
});
it.each(['get', 'post', 'put', 'patch', 'delete'])(
  'keeps retired responses before body parsing for %s',
  async (method) => {
    const response = await request(server)
      [method]('/api/gemini/legacy')
      .set('Content-Type', 'application/json')
      .send('{invalid');
    expect(response.status).toBe(410);
    expect(response.body).toEqual({ error: 'Google Gemini API has been retired.' });
  },
);
it('scopes wildcard CORS to public read routes and omits it on owner/internal routes', async () => {
  const admissionToken = 'test-admission-credential-0000000000000000000';
  const app = appFor({
    config: { ...config, admissionToken },
    urlService: { getUrl: async () => ({ short_url: 123 }), getUrlList: async () => ({ data: [] }) },
    blogService: {
      list: async () => ({ data: [], pagination: {} }),
      listAdmin: async () => ({ data: [], pagination: {} }),
    },
  });
  expect(
    (await request(app).get('/api/').set('Origin', 'https://khanos.dev')).headers['access-control-allow-origin'],
  ).toBe('*');
  expect(
    (await request(app).get('/api/url/123').set('Origin', 'https://khanos.dev')).headers['access-control-allow-origin'],
  ).toBe('*');
  expect(
    (await request(app).get('/api/blog').set('Origin', 'https://khanos.dev')).headers['access-control-allow-origin'],
  ).toBe('*');
  expect(
    (await request(app).get('/api/url').set('Origin', 'https://khanos.dev').set('Authorization', authorization))
      .headers['access-control-allow-origin'],
  ).toBeUndefined();
  expect(
    (await request(app).get('/api/blog/admin').set('Origin', 'https://khanos.dev').set('Authorization', authorization))
      .headers['access-control-allow-origin'],
  ).toBeUndefined();
  expect(
    (
      await request(app)
        .post('/api/admission')
        .set('Origin', 'https://khanos.dev')
        .set('Authorization', `Bearer ${admissionToken}`)
        .send({ kind: 'resolver', clientIp: '192.0.2.1', environment: 'production' })
    ).headers['access-control-allow-origin'],
  ).toBeUndefined();
});
