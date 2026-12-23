-- Provision a dedicated inbox. Never adopt an alias already assigned elsewhere.
DO $$
DECLARE
  box TEXT := gen_random_uuid()::text;
  shared TEXT;
  addr TEXT := 'grants@drpapifoundation.org';
BEGIN
  IF EXISTS (SELECT 1 FROM "MailboxAlias" WHERE canonical = addr) THEN
    RAISE NOTICE 'Existing grants alias preserved. Review its memberships manually.';
    RETURN;
  END IF;
  INSERT INTO "Mailbox" (id,label,type,active) VALUES (box,'Foundation grants','STAFF',true);
  INSERT INTO "MailboxAlias" (id,"mailboxId",canonical,address,active,"isDefault")
    VALUES (gen_random_uuid()::text,box,addr,addr,true,true);
  SELECT id INTO shared FROM "AdminUser" WHERE username='admin' AND "isActive" AND role='SUPER_ADMIN';
  IF shared IS NOT NULL THEN
    INSERT INTO "MailboxMembership" ("mailboxId","adminId","canRead","canSend")
      VALUES (box,shared,true,false);
    -- Pin to this ID. Renaming or recreating the login must not transfer rights.
    INSERT INTO "GrantMember" ("adminId","grantedBy",role,mandate,"changedAt")
      VALUES (shared,'bootstrap','DRAFTER',gen_random_uuid()::text,now());
    EXECUTE format('ALTER TABLE "MailboxMembership" ADD CONSTRAINT "grants_shared_read_only" CHECK ("mailboxId" <> %L OR "adminId" <> %L OR NOT "canSend")',box,shared);
  END IF;
END $$;
