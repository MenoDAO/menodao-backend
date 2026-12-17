import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeleteObjectCommand, GetObjectCommand, GetObjectTaggingCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_MIME_BYTES, scanFile } from './mail-security';

@Injectable()
export class MailStorage {
  private readonly s3: S3Client;

  constructor(private readonly config: ConfigService) {
    this.s3 = new S3Client({ region: this.config.get('ADMIN_MAIL_REGION') || 'us-east-1' });
  }

  get enabled() {
    return this.config.get('ADMIN_MAIL_ENABLED') === 'true' && Boolean(this.config.get('ADMIN_MAIL_BUCKET'));
  }

  get expiryEnabled() {
    return this.config.get('ADMIN_MAIL_EXPIRY_ENABLED') === 'true';
  }

  get bucket(): string {
    const bucket = this.config.get<string>('ADMIN_MAIL_BUCKET');
    if (!bucket) throw new ServiceUnavailableException('Mail storage unavailable');
    return bucket;
  }

  async get(key: string, limit = MAX_MIME_BYTES): Promise<Buffer> {
    const result = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of result.Body as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      if (bytes > limit) throw new Error('MAIL_OBJECT_TOO_LARGE');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, bytes);
  }

  async put(key: string, body: Buffer | string) {
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ServerSideEncryption: 'AES256',
    }));
  }

  async scanAttachment(body: Buffer): Promise<boolean> {
    if (this.config.get('ADMIN_MAIL_ATTACHMENT_SCANNER') !== 'guardduty') {
      return scanFile(this.config.get('ADMIN_MAIL_CLAMD_SOCKET'), body);
    }

    // The conditional write preserves the verdict for exactly these bytes
    // across HTTP and queue retries. The scanning role alone writes tags.
    const digest = createHash('sha256').update(body).digest();
    const bucket = this.config.get<string>('ADMIN_MAIL_SCAN_BUCKET');
    if (!bucket) throw new ServiceUnavailableException('Attachment scanner unavailable');
    const date = new Date().toISOString().slice(0, 10);
    const object = { Bucket: bucket, Key: `scan/${date}/${digest.toString('hex')}` };
    const deadline = AbortSignal.timeout(20_000);
    try {
      try {
        await this.s3.send(new PutObjectCommand({
          ...object, Body: body, ChecksumSHA256: digest.toString('base64'),
          IfNoneMatch: '*', ServerSideEncryption: 'AES256',
        }), { abortSignal: deadline });
      } catch (error) {
        if (!(error instanceof S3ServiceException) || error.$metadata.httpStatusCode !== 412) throw error;
      }

      while (!deadline.aborted) {
        const result = await this.s3.send(new GetObjectTaggingCommand(object), { abortSignal: deadline });
        const verdict = result.TagSet?.find(({ Key }) => Key === 'GuardDutyMalwareScanStatus')?.Value;
        if (verdict === 'NO_THREATS_FOUND') return true;
        if (verdict === 'THREATS_FOUND' || verdict === 'UNSUPPORTED') return false;
        if (verdict) break;
        await delay(1_000, undefined, { signal: deadline });
      }
    } catch {
      throw new ServiceUnavailableException('Attachment scan could not be verified. Try again shortly.');
    }
    throw new ServiceUnavailableException('Attachment scan could not be verified. Try again shortly.');
  }

  async delete(key: string) {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
