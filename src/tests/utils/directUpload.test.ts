import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ send: vi.fn(), waitUntil: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: mocks.waitUntil }));
vi.mock('@aws-sdk/client-s3', async (original) => {
  const actual = await original<typeof import('@aws-sdk/client-s3')>();
  return { ...actual, S3Client: class { send = mocks.send; } };
});

import errorHandler from '../../handlers/error';
import { removeAbandonedDirectUploads } from '../../utils/directUpload';
import { rfqUpload, uploadReviewImages } from '../../utils/s3Upload';

const USER = '64b000000000000000000001';
const key = (n: number, user = USER) => `direct-uploads/${user}/00000000-0000-4000-8000-00000000000${n}`;
const MB = 1024 * 1024;

describe('direct uploads', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as any)[req.path === '/admin' ? 'admin' : 'user'] = { _id: USER }; next(); });
    const echo: express.RequestHandler = (req, res) => {
      const files = (req.files as Express.Multer.File[]) || (req.file ? [req.file] : []);
      res.json({ body: req.body, files: files.map((f) => ({ field: f.fieldname, name: f.originalname, type: f.mimetype, size: f.size, text: f.buffer.toString() })) });
    };
    app.post('/single', rfqUpload.single('file'), echo);
    app.post('/admin', rfqUpload.single('file'), echo);
    app.post('/array', uploadReviewImages.array('images', 2), echo);
    app.use(errorHandler);
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  let stored: { type: string; size?: number };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stored = { type: 'application/pdf' };
    mocks.send.mockImplementation(async (command: any) => command.constructor.name === 'GetObjectCommand'
      ? { ContentLength: stored.size ?? 5, ContentType: stored.type, Body: { transformToByteArray: async () => Buffer.from('hello'), destroy: vi.fn() } }
      : {});
  });
  const names = () => mocks.send.mock.calls.map(([command]) => command.constructor.name);
  const post = async (path: string, body: unknown) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() as any };
  };

  it('hands the stored file and the other fields to the handler, then removes the copy', async () => {
    const { status, json } = await post('/single', { projectId: 'p1', directUploads: [{ field: 'file', key: key(1), name: 'plan.pdf' }] });
    expect(status).toBe(200);
    expect(json).toEqual({ body: { projectId: 'p1' }, files: [{ field: 'file', name: 'plan.pdf', type: 'application/pdf', size: 5, text: 'hello' }] });
    expect(names()).toEqual(['GetObjectCommand', 'DeleteObjectCommand']);
    expect(mocks.waitUntil).toHaveBeenCalledTimes(1);
  });

  it('works on admin routes, which identify the user differently', async () => {
    expect((await post('/admin', { directUploads: [{ field: 'file', key: key(1), name: 'a.pdf' }] })).json.files).toHaveLength(1);
  });

  it('still accepts ordinary multipart uploads', async () => {
    const form = new FormData();
    form.append('file', new Blob(['small'], { type: 'text/plain' }), 'a.txt');
    form.append('note', 'n');
    const response = await fetch(`${base}/single`, { method: 'POST', body: form });
    expect(await response.json()).toMatchObject({ body: { note: 'n' }, files: [{ name: 'a.txt', text: 'small' }] });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('never reads a file that the user did not upload', async () => {
    for (const bad of [key(1, '64b000000000000000000002'), 'id-proof/x.pdf', `${key(1)}/../x`, `direct-uploads/${USER}/`]) {
      expect((await post('/single', { directUploads: [{ field: 'file', key: bad, name: 'x' }] })).status, bad).toBe(400);
    }
    for (const bad of [[], 'x', [null], [{ field: 'file', key: key(1), name: 'a' }, { field: 'file', key: key(1), name: 'b' }]]) {
      expect((await post('/array', { directUploads: bad })).status).toBe(400);
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('applies the same size, type, count and field rules', async () => {
    const one = { directUploads: [{ field: 'file', key: key(1), name: 'a.pdf' }] };
    stored = { type: 'application/pdf', size: 10 * MB + 1 };
    expect(await post('/single', one)).toMatchObject({ status: 400, json: { msg: 'The uploaded file is too large. Choose a smaller file and try again.' } });
    stored = { type: 'text/html' };
    expect((await post('/single', one)).status).toBe(400);
    stored = { type: 'image/png' };
    const image = (n: number) => ({ field: 'images', key: key(n), name: `${n}.png` });
    expect((await post('/array', { directUploads: [image(1), image(2)] })).json.files).toHaveLength(2);
    expect((await post('/array', { directUploads: [image(1), image(2), image(3)] })).status).toBe(400);
    expect((await post('/array', { directUploads: [{ ...image(1), field: 'other' }] })).status).toBe(400);
  });

  it('removes only uploads abandoned for more than a day', async () => {
    const now = Date.now();
    mocks.send.mockImplementation(async (command: any) => command.constructor.name === 'ListObjectsV2Command'
      ? { Contents: [{ Key: key(1), LastModified: new Date(now - 25 * 3600_000) }, { Key: key(2), LastModified: new Date(now - 3600_000) }] }
      : {});
    expect(await removeAbandonedDirectUploads(now)).toBe(1);
    expect(mocks.send.mock.calls[1][0].input.Delete.Objects).toEqual([{ Key: key(1) }]);
  });
});
