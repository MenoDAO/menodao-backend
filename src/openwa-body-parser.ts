import type { INestApplication } from '@nestjs/common';
import * as express from 'express';

export const OPENWA_WEBHOOK_PATH = '/bot/webhook/openwa';

/**
 * Keeps the exact request bytes for the OpenWA webhook, which signs them
 * (X-OpenWA-Signature).
 *
 * The parser is wrapped on purpose. Nest installs its global JSON parser only
 * when no middleware named `jsonParser` is registered yet, and it does not
 * look at the mount path. Registering `express.json()` directly, even for this
 * one path, makes Nest skip its parser for every other route, so all JSON
 * request bodies (login, captcha tokens, forms) arrive empty.
 */
export function useOpenWaWebhookBodyParser(app: INestApplication): void {
  const parse = express.json({
    limit: '2mb',
    verify: (req: express.Request & { rawBody?: Buffer }, _res, body) => {
      req.rawBody = body;
    },
  });
  app.use(
    OPENWA_WEBHOOK_PATH,
    (req: express.Request, res: express.Response, next: express.NextFunction) =>
      parse(req, res, next),
  );
}
