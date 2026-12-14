import { DoctorWhatsappModule } from './doctor/doctor-whatsapp.module';
import { Logger, Module, Provider } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BotAiModule } from './ai/ai.module';
import { AssemblyAiModule } from './assemblyai/assemblyai.module';
import { BookingModule } from './booking/booking.module';
import { VoicePipelineModule } from './voice-pipeline/voice-pipeline.module';
import { WhatsappClientsModule } from './whatsapp-clients/whatsapp-clients.module';
import { FlaresendApiClient } from './whatsapp-clients/flaresend-api.client';
import { OpenWaApiClient } from './whatsapp-clients/openwa-api.client';
import { WaboxappApiClient } from './whatsapp-clients/waboxapp-api.client';
import { RoutingWhatsappClient } from './whatsapp-clients/routing-whatsapp.client';
import {
  IWhatsappClient,
  WHATSAPP_CLIENT,
} from './whatsapp-clients/whatsapp-provider.interface';
import { BotIdentityModule } from './identity/identity.module';
import { BotOnboardingModule } from './onboarding/bot-onboarding.module';
import { BotOnboardingService } from './onboarding/bot-onboarding.service';
import { BrandContextModule } from './context/brand-context.module';
import { BrandContextService } from './context/brand-context.service';
import { BotChatModule } from './chat/bot-chat.module';
import { BotGatewayService } from './webhook/bot-gateway.service';
import { BotGatewayController } from './webhook/bot-gateway.controller';
import { OpenWaInboundService } from './webhook/openwa-inbound.service';
import { BotInstancesModule } from './instances/bot-instances.module';
import { BotActionsModule } from './actions/bot-actions.module';
import { FieldDataModule } from './field-data/field-data.module';
import { VoucherModule } from '../voucher/voucher.module';

const logger = new Logger('BotModule');

const whatsappProviderFactory: Provider = {
  provide: WHATSAPP_CLIENT,
  inject: [
    ConfigService,
    FlaresendApiClient,
    WaboxappApiClient,
    OpenWaApiClient,
  ],
  useFactory: (
    configService: ConfigService,
    flaresendApiClient: FlaresendApiClient,
    waboxappApiClient: WaboxappApiClient,
    openWaApiClient: OpenWaApiClient,
  ) => {
    // BOT_ prefix: this selects the bot gateway's outbound client only.
    // The backend's own Meta stack (/whatsapp/webhook) is unaffected.
    const provider = (
      configService.get<string>('BOT_WHATSAPP_PROVIDER') ?? 'flaresend'
    ).toLowerCase();
    logger.log(`Wiring WHATSAPP_CLIENT token to "${provider}" provider.`);
    let fallback: IWhatsappClient;
    switch (provider) {
      case 'openwa':
        // Every send then needs an OpenWA session (context or thread).
        fallback = openWaApiClient;
        break;
      case 'waboxapp':
        fallback = waboxappApiClient;
        break;
      case 'meta':
        // Meta sends go through the existing backend MetaApiService.
        // Fall back to Waboxapp client shape so bot gateway still boots;
        // Meta inbound text stays on /whatsapp/webhook in production.
        logger.warn(
          'BOT_WHATSAPP_PROVIDER=meta — bot gateway send uses Waboxapp client; configure Meta via /whatsapp/webhook.',
        );
        fallback = waboxappApiClient;
        break;
      case 'flaresend':
      default:
        fallback = flaresendApiClient;
    }
    // Replies to OpenWA clinic numbers leave from the same session; all other
    // conversations keep using the configured provider.
    return provider === 'openwa'
      ? openWaApiClient
      : new RoutingWhatsappClient(fallback, openWaApiClient);
  },
};

@Module({
  imports: [
    ConfigModule,
    BotAiModule,
    DoctorWhatsappModule,
    AssemblyAiModule,
    BookingModule,
    VoicePipelineModule,
    WhatsappClientsModule,
    BotInstancesModule,
    BotIdentityModule,
    BotOnboardingModule,
    BrandContextModule,
    BotChatModule,
    BotActionsModule,
    FieldDataModule,
    VoucherModule,
  ],
  controllers: [BotGatewayController],
  providers: [
    whatsappProviderFactory,
    BotGatewayService,
    OpenWaInboundService,
    BotOnboardingService,
    BrandContextService,
  ],
  exports: [
    BotIdentityModule,
    BotOnboardingModule,
    BrandContextModule,
    BotGatewayService,
    BotActionsModule,
  ],
})
export class BotModule {}
