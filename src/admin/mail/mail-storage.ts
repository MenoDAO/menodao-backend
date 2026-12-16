import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { MAX_MIME_BYTES } from './mail-security';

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

  async delete(key: string) {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
