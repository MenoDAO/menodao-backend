CREATE TABLE "DoctorBotSession" (
    "staffId" TEXT PRIMARY KEY REFERENCES "StaffUser"(id) ON DELETE CASCADE ON UPDATE CASCADE,
    "pairingHash" TEXT,
    "pairExpiresAt" TIMESTAMP(3),
    "activeUntil" TIMESTAMP(3),
    "visitId" TEXT,
    "draft" TEXT,
    "draftSource" TEXT,
    "draftRef" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "DoctorVisitNote" (
    "id" TEXT PRIMARY KEY,
    "visitId" TEXT NOT NULL REFERENCES "Visit"(id) ON DELETE CASCADE ON UPDATE CASCADE,
    "staffId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "DoctorVisitNote_visitId_createdAt_idx" ON "DoctorVisitNote"("visitId", "createdAt");
