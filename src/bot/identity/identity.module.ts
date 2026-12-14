import { Module } from '@nestjs/common';
import { SmsModule } from '../../sms/sms.module';
import { BotIdentityService } from './bot-identity.service';
import { BotPhoneLinkService } from './bot-phone-link.service';

@Module({
  imports: [SmsModule],
  providers: [BotIdentityService, BotPhoneLinkService],
  exports: [BotIdentityService, BotPhoneLinkService],
})
export class BotIdentityModule {}
