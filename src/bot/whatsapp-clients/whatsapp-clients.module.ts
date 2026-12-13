import { Module } from '@nestjs/common';
import { BotInstancesModule } from '../instances/bot-instances.module';
import { FlaresendApiClient } from './flaresend-api.client';
import { OpenWaApiClient } from './openwa-api.client';
import {
  PATIENT_WHATSAPP_CLIENT,
  RoutingWhatsappClient,
} from './routing-whatsapp.client';
import { WaboxappApiClient } from './waboxapp-api.client';
import { WhatsappApiClient } from './whatsapp-api.client';

@Module({
  imports: [BotInstancesModule],
  providers: [
    FlaresendApiClient,
    WaboxappApiClient,
    WhatsappApiClient,
    OpenWaApiClient,
    {
      // Notices and reminders: clinic numbers via OpenWA, everyone else via
      // FlareSend (their sender before OpenWA existed).
      provide: PATIENT_WHATSAPP_CLIENT,
      inject: [FlaresendApiClient, OpenWaApiClient],
      useFactory: (flaresend: FlaresendApiClient, openWa: OpenWaApiClient) =>
        new RoutingWhatsappClient(flaresend, openWa),
    },
  ],
  exports: [
    FlaresendApiClient,
    WaboxappApiClient,
    WhatsappApiClient,
    OpenWaApiClient,
    PATIENT_WHATSAPP_CLIENT,
  ],
})
export class WhatsappClientsModule {}
