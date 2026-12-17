import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetObjectTaggingCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { MailStorage } from './mail-storage';

describe('GuardDuty attachment verdicts', () => {
  const storage = new MailStorage(new ConfigService({
    ADMIN_MAIL_ATTACHMENT_SCANNER: 'guardduty',
    ADMIN_MAIL_SCAN_BUCKET: 'private-scan-staging',
  }));
  const attachment = Buffer.from('Synthetic attachment');

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['NO_THREATS_FOUND', true],
    ['THREATS_FOUND', false],
    ['UNSUPPORTED', false],
  ])('maps the %s verdict from the exact staged object', async (verdict, expected) => {
    const send = jest.spyOn(S3Client.prototype, 'send').mockImplementationOnce(async (command) => {
      expect(command).toBeInstanceOf(PutObjectCommand);
      expect(command.input).toMatchObject({ Bucket: 'private-scan-staging', IfNoneMatch: '*', Body: attachment });
      throw new S3ServiceException({
        name: 'PreconditionFailed', $fault: 'client', $metadata: { httpStatusCode: 412 },
      });
    }).mockImplementationOnce(async (command) => {
      expect(command).toBeInstanceOf(GetObjectTaggingCommand);
      return { TagSet: [{ Key: 'GuardDutyMalwareScanStatus', Value: verdict }] };
    });
    await expect(storage.scanAttachment(attachment)).resolves.toBe(expected);
    const [write, read] = send.mock.calls;
    expect(write[0].input.Key).toBe(read[0].input.Key);
  });

  it.each(['FAILED', 'ACCESS_DENIED', 'UNRECOGNIZED'])('fails closed for %s', async (verdict) => {
    jest.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({} as never)
      .mockResolvedValueOnce({ TagSet: [{ Key: 'GuardDutyMalwareScanStatus', Value: verdict }] } as never);
    await expect(storage.scanAttachment(attachment)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
