-- Tamper-evident audit trail: every AdminConfigAuditLog row is numbered and
-- hashed together with the hash of the row before it. The chain is built by the
-- database so that concurrent writers, and writers other than the API, cannot
-- fork or skip it.

ALTER TABLE "AdminConfigAuditLog" ADD COLUMN "targetEntity" TEXT;
ALTER TABLE "AdminConfigAuditLog" ADD COLUMN "requestId" TEXT;
ALTER TABLE "AdminConfigAuditLog" ADD COLUMN "sequence" INTEGER;
ALTER TABLE "AdminConfigAuditLog" ADD COLUMN "hash" TEXT;
ALTER TABLE "AdminConfigAuditLog" ADD COLUMN "previousHash" TEXT;

-- Covers every column except the hash itself. Add new columns here (and re-chain) or
-- they will not be protected.
CREATE FUNCTION "admin_audit_row_hash"(r "AdminConfigAuditLog") RETURNS TEXT AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(
        r."sequence", r."previousHash", r."id", r."action", r."actorId", r."actorEmail",
        r."actorIp", r."ipAddress", r."userAgent", r."result", r."targetEntity",
        r."requestId", r."configVersion", r."previousVersion", r."changedKeys",
        r."diff", r."metadata", to_char(r."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS')
    )::text, 'UTF8')), 'hex');
$$ LANGUAGE sql STABLE SET search_path FROM CURRENT;

-- Chain the entries written before this migration, oldest first.
ALTER TABLE "AdminConfigAuditLog" DISABLE TRIGGER "AdminConfigAuditLog_append_only";

DO $$
DECLARE
    r "AdminConfigAuditLog";
    seq INTEGER := 0;
    prev TEXT := NULL;
BEGIN
    FOR r IN SELECT * FROM "AdminConfigAuditLog" ORDER BY "createdAt", "id" LOOP
        seq := seq + 1;
        r."targetEntity" := r."metadata"::jsonb ->> 'targetEntity';
        r."sequence" := seq;
        r."previousHash" := prev;
        prev := "admin_audit_row_hash"(r);
        UPDATE "AdminConfigAuditLog"
        SET "targetEntity" = r."targetEntity", "sequence" = seq,
            "previousHash" = r."previousHash", "hash" = prev
        WHERE "id" = r."id";
    END LOOP;
END;
$$;

ALTER TABLE "AdminConfigAuditLog" ENABLE TRIGGER "AdminConfigAuditLog_append_only";

CREATE UNIQUE INDEX "AdminConfigAuditLog_sequence_key" ON "AdminConfigAuditLog"("sequence");
CREATE INDEX "AdminConfigAuditLog_targetEntity_idx" ON "AdminConfigAuditLog"("targetEntity");
CREATE INDEX "AdminConfigAuditLog_requestId_idx" ON "AdminConfigAuditLog"("requestId");

-- Values supplied by the client for the chain columns are always overwritten.
CREATE FUNCTION "chain_admin_audit_log"() RETURNS TRIGGER AS $$
DECLARE
    last_sequence INTEGER;
    last_hash TEXT;
BEGIN
    -- Held until commit, so appends are serialised.
    PERFORM pg_advisory_xact_lock(hashtext('AdminConfigAuditLog'));
    SELECT "sequence", "hash" INTO last_sequence, last_hash
    FROM "AdminConfigAuditLog" ORDER BY "sequence" DESC NULLS LAST LIMIT 1;

    NEW."sequence" := COALESCE(last_sequence, 0) + 1;
    NEW."previousHash" := last_hash;
    NEW."hash" := "admin_audit_row_hash"(NEW);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path FROM CURRENT;

CREATE TRIGGER "AdminConfigAuditLog_chain"
BEFORE INSERT ON "AdminConfigAuditLog"
FOR EACH ROW EXECUTE FUNCTION "chain_admin_audit_log"();

-- The existing append-only trigger is row-level and does not see TRUNCATE.
CREATE TRIGGER "AdminConfigAuditLog_no_truncate"
BEFORE TRUNCATE ON "AdminConfigAuditLog"
FOR EACH STATEMENT EXECUTE FUNCTION "prevent_admin_audit_log_mutation"();

-- Recomputes the whole chain. "brokenAt" is the first sequence that does not verify.
CREATE FUNCTION "verify_admin_audit_chain"()
RETURNS TABLE ("valid" BOOLEAN, "entries" INTEGER, "brokenAt" INTEGER, "headHash" TEXT) AS $$
    WITH checked AS (
        SELECT a."sequence" AS seq, a."hash" AS row_hash,
               a."hash" IS NOT DISTINCT FROM "admin_audit_row_hash"(a)
               AND a."previousHash" IS NOT DISTINCT FROM lag(a."hash") OVER w
               AND a."sequence" IS NOT DISTINCT FROM (COALESCE(lag(a."sequence") OVER w, 0) + 1) AS ok
        FROM "AdminConfigAuditLog" a
        WINDOW w AS (ORDER BY a."sequence")
    )
    SELECT COALESCE(bool_and(ok), TRUE), count(*)::int, min(seq) FILTER (WHERE NOT ok),
           (SELECT row_hash FROM checked ORDER BY seq DESC NULLS LAST LIMIT 1)
    FROM checked;
$$ LANGUAGE sql STABLE SET search_path FROM CURRENT;

-- Admin roles have no API: they are changed by the seed or directly in SQL, so the
-- change is captured here. The actor is the database role that made it.
CREATE FUNCTION "audit_admin_role_change"() RETURNS TRIGGER AS $$
DECLARE
    old_role TEXT := CASE WHEN TG_OP <> 'INSERT' THEN OLD."role"::text END;
    new_role TEXT := CASE WHEN TG_OP <> 'DELETE' THEN NEW."role"::text END;
BEGIN
    IF old_role IS DISTINCT FROM new_role THEN
        INSERT INTO "AdminConfigAuditLog"
            ("id", "action", "actorId", "targetEntity", "changedKeys", "diff", "createdAt")
        VALUES (
            gen_random_uuid()::text, 'ADMIN_ROLE_CHANGE', 'db:' || session_user,
            'admin:' || CASE WHEN TG_OP = 'DELETE' THEN OLD."id" ELSE NEW."id" END,
            '["role"]',
            jsonb_build_object('role', jsonb_build_object('before', old_role, 'after', new_role))::text,
            clock_timestamp() AT TIME ZONE 'UTC'
        );
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path FROM CURRENT;

CREATE TRIGGER "AdminUser_audit_role"
AFTER INSERT OR DELETE OR UPDATE OF "role" ON "AdminUser"
FOR EACH ROW EXECUTE FUNCTION "audit_admin_role_change"();
