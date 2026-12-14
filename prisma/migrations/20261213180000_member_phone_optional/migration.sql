-- WhatsApp privacy-id (LID) contacts are kept as Members before they share a
-- phone number; the number is added after SMS verification when a flow needs it.
-- The unique index stays: Postgres allows many NULLs under a UNIQUE index.
ALTER TABLE "Member" ALTER COLUMN "phoneNumber" DROP NOT NULL;
