import crypto from 'crypto';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { waitUntil } from '@vercel/functions';
import { NextFunction, Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { UserFacingError } from './appErrors';

/**
 * Vercel rejects request bodies over 4.5 MB before they reach this app, so the
 * website sends larger files straight to S3 and then names them in the request.
 * `acceptDirectUploads` loads those files into `req.file` / `req.files`, applying
 * the same type, size and count rules as multer: handlers see no difference.
 */
const PREFIX = 'direct-uploads/';
const URL_TTL_SECONDS = 15 * 60;
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
export const DIRECT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const DIRECT_UPLOAD_MAX_FILES = 10;
/** Files are held in memory while they are checked. */
const MAX_REQUEST_BYTES = 250 * 1024 * 1024;

const bucket = () => process.env.S3_BUCKET_NAME || 'fixera-uploads';

let client: S3Client | undefined;
const s3 = (): S3Client =>
  (client ??= new S3Client({
    region: process.env.AWS_REGION || 'us-east-1',
    // The default adds a checksum of an empty body to signed URLs, which makes
    // S3 reject the browser's upload.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    },
  }));

export interface DirectUploadRequestFile {
  type: string;
  size: number;
}

/** One signed PUT per file. The signature fixes the size and type. */
export const createDirectUploads = (userId: string, files: DirectUploadRequestFile[]) =>
  Promise.all(
    files.map(async ({ type, size }) => {
      const key = `${PREFIX}${userId}/${crypto.randomUUID()}`;
      const url = await getSignedUrl(
        s3(),
        new PutObjectCommand({ Bucket: bucket(), Key: key, ContentType: type, ContentLength: size }),
        { expiresIn: URL_TTL_SECONDS, signableHeaders: new Set(['content-type', 'content-length', 'host']) },
      );
      return { key, url };
    }),
  );

interface DirectUploadReference {
  field: string;
  key: string;
  name: string;
}

const OWN_KEY = /^direct-uploads\/([a-f0-9]{24})\/[a-f0-9-]{36}$/;

const parseReferences = (value: unknown, userId: string): DirectUploadReference[] => {
  const invalid = () => new UserFacingError(400, 'The file upload could not be processed. Check the file and try again.', 'VALIDATION');
  if (!Array.isArray(value) || value.length === 0) throw invalid();
  const references = value.map((entry) => {
    const { field, key, name } = (entry ?? {}) as Record<string, unknown>;
    if (typeof field !== 'string' || typeof key !== 'string' || typeof name !== 'string') throw invalid();
    // Only files this same user uploaded, never another object in the bucket.
    if (OWN_KEY.exec(key)?.[1] !== userId) throw invalid();
    return { field, key, name };
  });
  if (new Set(references.map(({ key }) => key)).size !== references.length) throw invalid();
  return references;
};

const loadFile = async ({ field, key, name }: DirectUploadReference, maxBytes: number, budget: { left: number }) => {
  const object = await s3()
    .send(new GetObjectCommand({ Bucket: bucket(), Key: key }))
    .catch((error: { name?: string }) => {
      if (error?.name === 'NoSuchKey') {
        throw new UserFacingError(400, 'The file upload could not be processed. Check the file and try again.', 'VALIDATION');
      }
      console.error('Direct upload could not be read:', error);
      throw new UserFacingError(502, "We couldn't store the uploaded file. Please try again.", 'UNAVAILABLE');
    });
  const size = object.ContentLength ?? Infinity;
  budget.left -= size;
  if (size > maxBytes || budget.left < 0) {
    (object.Body as unknown as { destroy?: () => void } | undefined)?.destroy?.();
    throw new multer.MulterError('LIMIT_FILE_SIZE', field);
  }
  const buffer = Buffer.from(await object.Body!.transformToByteArray());
  return {
    fieldname: field,
    originalname: name,
    encoding: '7bit',
    mimetype: object.ContentType || 'application/octet-stream',
    size: buffer.length,
    buffer,
  } as Express.Multer.File;
};

const discard = (keys: string[]) => {
  waitUntil(
    Promise.all(keys.map((Key) => s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key })))).catch((error) => {
      // The daily cleanup removes what stays behind.
      console.error('Direct upload could not be removed:', error?.message || error);
    }),
  );
};

type FileFilter = NonNullable<multer.Options['fileFilter']>;

const passesFilter = (filter: FileFilter, req: Request, file: Express.Multer.File) =>
  new Promise<boolean>((resolve, reject) => {
    const callback = ((error: Error | null, accepted?: boolean) =>
      error ? reject(error) : resolve(Boolean(accepted))) as multer.FileFilterCallback;
    filter(req, file, callback);
  });

/** `multer(options)` whose `single` and `array` also accept files uploaded directly to S3. */
export const acceptDirectUploads = (
  options: { fileFilter: FileFilter; limits: { fileSize: number; files?: number } },
) => {
  const multipart = multer({ storage: multer.memoryStorage(), ...options });

  const wrap = (field: string, maxCount: number, fallback: RequestHandler, assign: (req: Request, files: Express.Multer.File[]) => void): RequestHandler =>
    async (req: Request, res: Response, next: NextFunction) => {
      const body = req.body as Record<string, unknown> | undefined;
      if (!req.is('application/json') || body?.directUploads === undefined) return fallback(req, res, next);

      const claimed = body.directUploads;
      delete body.directUploads;
      let keys: string[] = [];
      try {
        // Admin routes set `req.admin` only.
        const userId = String(req.user?._id || req.admin?._id || '');
        const references = parseReferences(claimed, userId);
        keys = references.map(({ key }) => key);
        const unexpected = references.find((reference) => reference.field !== field);
        if (unexpected) throw new multer.MulterError('LIMIT_UNEXPECTED_FILE', unexpected.field);
        if (references.length > maxCount) throw new multer.MulterError('LIMIT_UNEXPECTED_FILE', field);

        const budget = { left: MAX_REQUEST_BYTES };
        const files: Express.Multer.File[] = [];
        for (const reference of references) {
          const file = await loadFile(reference, options.limits.fileSize, budget);
          if (await passesFilter(options.fileFilter, req, file)) files.push(file);
        }
        assign(req, files);
      } catch (error) {
        return next(error);
      } finally {
        if (keys.length > 0) discard(keys);
      }
      return next();
    };

  return {
    single: (field: string) => wrap(field, 1, multipart.single(field), (req, [file]) => { req.file = file; }),
    array: (field: string, maxCount: number) =>
      wrap(field, maxCount, multipart.array(field, maxCount), (req, files) => { req.files = files; }),
  };
};

/** Removes uploads whose request never followed. Runs from the daily cron. */
export const removeAbandonedDirectUploads = async (now = Date.now()): Promise<number> => {
  let removed = 0;
  let ContinuationToken: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: PREFIX, ContinuationToken }));
    const stale = (page.Contents || []).filter(
      ({ Key, LastModified }) => Key?.startsWith(PREFIX) && LastModified && now - LastModified.getTime() > ABANDONED_AFTER_MS,
    );
    if (stale.length > 0) {
      await s3().send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: stale.map(({ Key }) => ({ Key: Key! })), Quiet: true } }));
      removed += stale.length;
    }
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return removed;
};
