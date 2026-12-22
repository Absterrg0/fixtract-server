import { Request, Response } from 'express';
import { createDirectUploads, DIRECT_UPLOAD_MAX_BYTES, DIRECT_UPLOAD_MAX_FILES } from '../../utils/directUpload';
import { sendHandlerError } from '../../utils/handlerErrors';

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/**
 * Signed URLs for sending files straight to storage.
 * @route POST /api/uploads/direct
 */
export const createDirectUploadUrls = async (req: Request, res: Response) => {
  try {
    const files: unknown = req.body?.files;
    if (!Array.isArray(files) || files.length === 0 || files.length > DIRECT_UPLOAD_MAX_FILES) {
      return res.status(400).json({
        success: false,
        msg: 'Too many files were uploaded. Reduce the number of files and try again.',
        code: 'VALIDATION',
      });
    }
    const requested = files.map((file) => ({ type: file?.type, size: file?.size }));
    if (requested.some(({ size }) => Number.isInteger(size) && size > DIRECT_UPLOAD_MAX_BYTES)) {
      return res.status(400).json({
        success: false,
        msg: 'The uploaded file is too large. Choose a smaller file and try again.',
        code: 'VALIDATION',
      });
    }
    if (requested.some(({ type, size }) => typeof type !== 'string' || !MIME.test(type) || !Number.isInteger(size) || size <= 0)) {
      return res.status(400).json({
        success: false,
        msg: 'The file upload could not be processed. Check the file and try again.',
        code: 'VALIDATION',
      });
    }
    const uploads = await createDirectUploads(String(req.user!._id), requested);
    return res.json({ success: true, data: { uploads } });
  } catch (error) {
    return sendHandlerError(res, error, "We couldn't store the uploaded file. Please try again.");
  }
};
