import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { s3ObjectExists } from '../../utils/s3Upload';

afterEach(() => vi.restoreAllMocks());

describe('s3ObjectExists', () => {
  it('sends HeadObject and resolves true when the object exists', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    await expect(s3ObjectExists('tutorial-videos/onboarding-intro.mp4')).resolves.toBe(true);
    const command = send.mock.calls[0][0] as HeadObjectCommand;
    expect(command).toBeInstanceOf(HeadObjectCommand);
    expect(command.input.Key).toBe('tutorial-videos/onboarding-intro.mp4');
  });

  it('resolves false when S3 answers 404', async () => {
    vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
      Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }) as never,
    );
    await expect(s3ObjectExists('missing.mp4')).resolves.toBe(false);
  });

  it('rethrows other S3 errors', async () => {
    vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
      Object.assign(new Error('Forbidden'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } }) as never,
    );
    await expect(s3ObjectExists('x.mp4')).rejects.toThrow('Forbidden');
  });
});
