-- OpenWA sessions record the gateway shard that holds them. Additive and
-- nullable: existing FlareSend rows are untouched.
ALTER TABLE "BotWhatsappInstance" ADD COLUMN "gatewayUrl" TEXT;
CREATE INDEX "BotWhatsappInstance_provider_gatewayUrl_idx" ON "BotWhatsappInstance"("provider", "gatewayUrl");
