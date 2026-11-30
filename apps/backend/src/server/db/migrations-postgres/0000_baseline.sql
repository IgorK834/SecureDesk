-- PostgreSQL baseline for the legacy schema through 0009_observability_state.
-- Audit timestamps and details retain their hashed text representation.

CREATE TABLE "roles" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "description" text NOT NULL
);
CREATE UNIQUE INDEX "roles_name_unique" ON "roles" ("name");

CREATE TABLE "permissions" (
  "id" text PRIMARY KEY NOT NULL,
  "code" text NOT NULL,
  "description" text NOT NULL
);
CREATE UNIQUE INDEX "permissions_code_unique" ON "permissions" ("code");

CREATE TABLE "role_permissions" (
  "role_id" text NOT NULL,
  "permission_id" text NOT NULL,
  PRIMARY KEY("role_id", "permission_id"),
  FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON UPDATE no action ON DELETE no action,
  FOREIGN KEY ("permission_id") REFERENCES "permissions"("id") ON UPDATE no action ON DELETE no action
);

CREATE TABLE "users" (
  "id" uuid PRIMARY KEY NOT NULL,
  "login" text NOT NULL,
  "login_normalized" text NOT NULL,
  "first_name" text NOT NULL,
  "last_name" text NOT NULL,
  "role_id" text NOT NULL,
  "password_hash" text NOT NULL,
  "must_change_password" boolean NOT NULL,
  "temporary_password_expires_at" timestamptz,
  "password_changed_at" timestamptz,
  "is_blocked" boolean DEFAULT false NOT NULL,
  "deleted_at" timestamptz,
  "created_at" timestamptz NOT NULL,
  "updated_at" timestamptz NOT NULL,
  "totp_secret_encrypted" text,
  "totp_enabled_at" timestamptz,
  "totp_last_used_step" integer,
  FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON UPDATE no action ON DELETE no action
);
CREATE UNIQUE INDEX "users_login_normalized_unique" ON "users" ("login_normalized");
CREATE INDEX "users_role_id_idx" ON "users" ("role_id");

CREATE TABLE "password_history" (
  "id" uuid PRIMARY KEY NOT NULL,
  "user_id" uuid NOT NULL,
  "password_hash" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action
);
CREATE INDEX "password_history_user_id_idx" ON "password_history" ("user_id");

CREATE TABLE "sessions" (
  "id" uuid PRIMARY KEY NOT NULL,
  "user_id" uuid NOT NULL,
  "token_hash" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  "last_activity_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  "auth_stage" text NOT NULL,
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action,
  CONSTRAINT "sessions_auth_stage_check" CHECK ("auth_stage" IN ('INITIAL_PASSWORD_CHANGE', 'PASSWORD_EXPIRED', 'TOTP_CHALLENGE', 'FULLY_AUTHENTICATED'))
);
CREATE INDEX "sessions_last_activity_at_idx" ON "sessions" ("last_activity_at");
CREATE UNIQUE INDEX "sessions_token_hash_unique" ON "sessions" ("token_hash");
CREATE INDEX "sessions_user_id_idx" ON "sessions" ("user_id");

CREATE TABLE "tickets" (
  "id" uuid PRIMARY KEY NOT NULL,
  "title" text NOT NULL,
  "description" text NOT NULL,
  "status" text DEFAULT 'OPEN' NOT NULL,
  "created_by_user_id" uuid NOT NULL,
  "assigned_to_user_id" uuid,
  "created_at" timestamptz NOT NULL,
  "updated_at" timestamptz NOT NULL,
  FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action,
  FOREIGN KEY ("assigned_to_user_id") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action,
  CONSTRAINT "tickets_status_check" CHECK ("status" IN ('OPEN', 'IN_PROGRESS', 'RESOLVED'))
);
CREATE INDEX "tickets_assigned_to_user_id_idx" ON "tickets" ("assigned_to_user_id");
CREATE INDEX "tickets_created_by_user_id_idx" ON "tickets" ("created_by_user_id");
CREATE INDEX "tickets_status_idx" ON "tickets" ("status");

CREATE TABLE "security_settings" (
  "id" integer PRIMARY KEY NOT NULL,
  "min_password_length" integer DEFAULT 12 NOT NULL,
  "reject_personal_data_in_password" boolean DEFAULT false NOT NULL,
  "password_max_age_days" integer,
  "session_idle_timeout_minutes" integer DEFAULT 15 NOT NULL,
  "max_failed_login_attempts" integer DEFAULT 5 NOT NULL,
  "ip_failed_attempt_limit" integer DEFAULT 20 NOT NULL,
  "spraying_distinct_login_threshold" integer DEFAULT 8 NOT NULL,
  "security_event_retention_days" integer DEFAULT 90 NOT NULL,
  "updated_at" timestamptz NOT NULL,
  "updated_by" uuid,
  FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action,
  CONSTRAINT "security_settings_singleton_check" CHECK ("id" = 1),
  CONSTRAINT "security_settings_min_password_length_check" CHECK ("min_password_length" >= 12),
  CONSTRAINT "security_settings_max_failed_login_attempts_check" CHECK ("max_failed_login_attempts" BETWEEN 3 AND 20),
  CONSTRAINT "security_settings_ip_failed_attempt_limit_check" CHECK ("ip_failed_attempt_limit" BETWEEN 5 AND 500),
  CONSTRAINT "security_settings_spraying_distinct_login_threshold_check" CHECK ("spraying_distinct_login_threshold" BETWEEN 3 AND 50),
  CONSTRAINT "security_settings_security_event_retention_days_check" CHECK ("security_event_retention_days" BETWEEN 7 AND 365)
);

CREATE TABLE "login_attempts" (
  "id" uuid PRIMARY KEY NOT NULL,
  "login_normalized" text,
  "ip_key" text NOT NULL,
  "kind" text NOT NULL,
  "outcome" text NOT NULL,
  "occurred_at" timestamptz NOT NULL,
  "resolved_at" timestamptz,
  CONSTRAINT "login_attempts_kind_check" CHECK ("kind" IN ('CREDENTIAL', 'PASSWORD_CHANGE', 'CAPTCHA', 'HONEYPOT', 'MARKER')),
  CONSTRAINT "login_attempts_outcome_check" CHECK ("outcome" IN ('PENDING', 'FAILED', 'SUCCESS', 'CLEARED'))
);
CREATE INDEX "login_attempts_ip_occurred_idx" ON "login_attempts" ("ip_key","occurred_at");
CREATE INDEX "login_attempts_login_occurred_idx" ON "login_attempts" ("login_normalized","occurred_at");
CREATE INDEX "login_attempts_occurred_at_idx" ON "login_attempts" ("occurred_at");

CREATE TABLE "honeytokens" (
  "id" text PRIMARY KEY NOT NULL,
  "kind" text NOT NULL,
  "label" text NOT NULL,
  "login_normalized" text,
  "alert_url_env" text,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz NOT NULL,
  "last_triggered_at" timestamptz,
  "trigger_count" integer DEFAULT 0 NOT NULL,
  CONSTRAINT "honeytokens_kind_check" CHECK ("kind" IN ('ACCOUNT_TRAP', 'AWS_KEYS'))
);
CREATE UNIQUE INDEX "honeytokens_login_normalized_unique" ON "honeytokens" ("login_normalized");

CREATE TABLE "security_events" (
  "id" uuid PRIMARY KEY NOT NULL,
  "type" text NOT NULL,
  "severity" text NOT NULL,
  "occurred_at" timestamptz NOT NULL,
  "ip_key" text,
  "user_agent" text,
  "login_normalized" text,
  "user_id" uuid,
  "honeytoken_id" text,
  "details" jsonb NOT NULL,
  "request_id" text NOT NULL,
  "acknowledged_at" timestamptz,
  "acknowledged_by" uuid,
  "alert_status" text DEFAULT 'NONE' NOT NULL,
  "alert_attempted_at" timestamptz,
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action,
  FOREIGN KEY ("honeytoken_id") REFERENCES "honeytokens"("id") ON UPDATE no action ON DELETE no action,
  FOREIGN KEY ("acknowledged_by") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action,
  CONSTRAINT "security_events_severity_check" CHECK ("severity" IN ('INFO', 'WARNING', 'CRITICAL')),
  CONSTRAINT "security_events_alert_status_check" CHECK ("alert_status" IN ('NONE', 'PENDING', 'SENT', 'FAILED', 'SUPPRESSED'))
);
CREATE INDEX "security_events_occurred_at_idx" ON "security_events" ("occurred_at");
CREATE INDEX "security_events_severity_acknowledged_idx" ON "security_events" ("severity","acknowledged_at");
CREATE INDEX "security_events_type_idx" ON "security_events" ("type");
CREATE INDEX "security_events_user_id_idx" ON "security_events" ("user_id");
CREATE INDEX "security_events_honeytoken_id_idx" ON "security_events" ("honeytoken_id");
CREATE INDEX "security_events_acknowledged_by_idx" ON "security_events" ("acknowledged_by");

CREATE TABLE "captcha_challenges" (
  "id" uuid PRIMARY KEY NOT NULL,
  "purpose" text NOT NULL,
  "answer_mac" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "consumed_at" timestamptz,
  "ip_key" text NOT NULL
);
CREATE INDEX "captcha_challenges_expires_at_idx" ON "captcha_challenges" ("expires_at");

CREATE TABLE "audit_log" (
  "seq" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "id" uuid NOT NULL,
  "occurred_at" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_user_id" uuid,
  "actor_login" text,
  "subject_login" text,
  "subject_ref" text,
  "ip" text,
  "action" text NOT NULL,
  "description" text NOT NULL,
  "outcome" text NOT NULL,
  "details" text NOT NULL,
  "request_id" text NOT NULL,
  "prev_hash" text NOT NULL,
  "entry_hash" text NOT NULL,
  FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON UPDATE no action ON DELETE no action,
  CONSTRAINT "audit_log_actor_type_check" CHECK ("actor_type" IN ('USER', 'ANONYMOUS', 'SYSTEM')),
  CONSTRAINT "audit_log_outcome_check" CHECK ("outcome" IN ('SUCCESS', 'FAILURE')),
  CONSTRAINT "audit_log_prev_hash_length_check" CHECK (length("prev_hash") = 64),
  CONSTRAINT "audit_log_entry_hash_length_check" CHECK (length("entry_hash") = 64)
);
CREATE INDEX "audit_log_action_occurred_at_idx" ON "audit_log" ("action","occurred_at");
CREATE INDEX "audit_log_actor_user_id_occurred_at_idx" ON "audit_log" ("actor_user_id","occurred_at");
CREATE UNIQUE INDEX "audit_log_id_unique" ON "audit_log" ("id");
CREATE INDEX "audit_log_occurred_at_idx" ON "audit_log" ("occurred_at");
CREATE INDEX "audit_log_subject_login_action_seq_idx" ON "audit_log" ("subject_login","action","seq");
CREATE INDEX "audit_log_subject_login_occurred_at_idx" ON "audit_log" ("subject_login","occurred_at");
CREATE INDEX "audit_log_subject_ref_occurred_at_idx" ON "audit_log" ("subject_ref","occurred_at");

CREATE TABLE "canary_webhook_receipts" (
  "digest" text PRIMARY KEY NOT NULL,
  "received_at" bigint NOT NULL
);
CREATE INDEX "canary_webhook_receipts_received_at_idx" ON "canary_webhook_receipts" ("received_at");

CREATE TABLE "loki_ship_cursor" (
  "id" integer PRIMARY KEY NOT NULL,
  "destination" text NOT NULL,
  "last_seq" bigint NOT NULL,
  "last_hash" text NOT NULL,
  "lease_owner" text,
  "lease_until" bigint DEFAULT 0 NOT NULL,
  CONSTRAINT "loki_ship_cursor_singleton_check" CHECK ("id" = 1)
);

CREATE FUNCTION reject_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER audit_log_no_update_or_delete BEFORE UPDATE OR DELETE ON audit_log
FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_mutation();

CREATE FUNCTION protect_admin_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'The ADMIN account cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF NEW.login IS DISTINCT FROM OLD.login
    OR NEW.login_normalized IS DISTINCT FROM OLD.login_normalized
    OR NEW.role_id IS DISTINCT FROM OLD.role_id
    OR NEW.is_blocked OR NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'The ADMIN account cannot be renamed, re-roled, blocked or deleted'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER users_protect_admin BEFORE UPDATE OR DELETE ON users
FOR EACH ROW WHEN (OLD.login_normalized = 'admin') EXECUTE FUNCTION protect_admin_account();

GRANT SELECT, INSERT, UPDATE, DELETE ON roles, permissions, role_permissions, users,
  password_history, sessions, tickets, security_settings, login_attempts, honeytokens,
  security_events, captcha_challenges, canary_webhook_receipts, loki_ship_cursor TO securedesk_app;
GRANT SELECT, INSERT ON audit_log TO securedesk_app;
GRANT USAGE ON SEQUENCE audit_log_seq_seq TO securedesk_app;
