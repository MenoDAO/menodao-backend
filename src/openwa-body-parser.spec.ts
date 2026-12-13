import { Body, Controller, Module, Post, Req } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  OPENWA_WEBHOOK_PATH,
  useOpenWaWebhookBodyParser,
} from './openwa-body-parser';

@Controller()
class EchoController {
  @Post('echo')
  echo(@Body() body: unknown) {
    return { body };
  }

  @Post(OPENWA_WEBHOOK_PATH.slice(1))
  webhook(@Body() body: unknown, @Req() req: { rawBody?: Buffer }) {
    return { body, raw: req.rawBody?.toString('utf8') ?? null };
  }
}

@Module({ controllers: [EchoController] })
class EchoModule {}

describe('useOpenWaWebhookBodyParser', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [EchoModule],
    }).compile();
    app = moduleRef.createNestApplication();
    useOpenWaWebhookBodyParser(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('leaves the global JSON parser working for every other route', async () => {
    const res = await request(app.getHttpServer())
      .post('/echo')
      .send({ captchaToken: 'abc' })
      .expect(201);
    expect(res.body).toEqual({ body: { captchaToken: 'abc' } });
  });

  it('keeps the exact bytes for the OpenWA webhook', async () => {
    const payload = '{"event":"message.received",  "sessionId":"s-1"}';
    const res = await request(app.getHttpServer())
      .post(OPENWA_WEBHOOK_PATH)
      .set('content-type', 'application/json')
      .send(payload)
      .expect(201);
    expect(res.body.raw).toBe(payload);
    expect(res.body.body).toEqual({
      event: 'message.received',
      sessionId: 's-1',
    });
  });
});
