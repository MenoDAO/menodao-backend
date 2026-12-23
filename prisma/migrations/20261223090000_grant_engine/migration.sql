-- CreateTable
CREATE TABLE "GrantApplication" (
    "id" TEXT NOT NULL,
    "identity" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalId" TEXT,
    "research" JSONB,
    "dossier" JSONB NOT NULL,
    "phase" TEXT NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "owner" TEXT NOT NULL,
    "approvedBy" TEXT,
    "mandate" TEXT,
    "messageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GrantApplication_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GrantEvent" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GrantEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GrantMember" (
    "adminId" TEXT NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "mandate" TEXT NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GrantMember_pkey" PRIMARY KEY ("adminId")
);

-- CreateIndex
CREATE UNIQUE INDEX "GrantApplication_identity_key" ON "GrantApplication"("identity");

-- CreateIndex
CREATE UNIQUE INDEX "GrantApplication_source_key" ON "GrantApplication"("source");

-- CreateIndex
CREATE UNIQUE INDEX "GrantApplication_externalId_key" ON "GrantApplication"("externalId");

-- CreateIndex
CREATE UNIQUE INDEX "GrantApplication_messageId_key" ON "GrantApplication"("messageId");

-- CreateIndex
CREATE INDEX "GrantApplication_phase_updatedAt_idx" ON "GrantApplication"("phase", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "GrantEvent_applicationId_version_key" ON "GrantEvent"("applicationId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "GrantMember_mandate_key" ON "GrantMember"("mandate");

-- AddForeignKey
ALTER TABLE "GrantEvent" ADD CONSTRAINT "GrantEvent_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "GrantApplication"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
