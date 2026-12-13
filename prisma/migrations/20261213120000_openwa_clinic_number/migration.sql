-- Link an OpenWA WhatsApp number to the clinic that owns it (one per clinic).
ALTER TABLE "BotWhatsappInstance" ADD COLUMN "clinicId" TEXT;

CREATE UNIQUE INDEX "BotWhatsappInstance_clinicId_key" ON "BotWhatsappInstance"("clinicId");

ALTER TABLE "BotWhatsappInstance" ADD CONSTRAINT "BotWhatsappInstance_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE SET NULL ON UPDATE CASCADE;
