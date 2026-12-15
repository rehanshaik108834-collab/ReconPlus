CREATE TABLE app.users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text UNIQUE NOT NULL,
 password_hash text NOT NULL CHECK(password_hash LIKE '$argon2id$%'),
 enabled boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE app.roles (name text PRIMARY KEY);
INSERT INTO app.roles VALUES ('viewer'),('operator'),('finance'),('admin');
CREATE TABLE app.user_roles (
 user_id uuid REFERENCES app.users, role text REFERENCES app.roles, PRIMARY KEY(user_id,role)
);
CREATE TABLE app.sessions (
 token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES app.users,
 issued_at timestamptz NOT NULL DEFAULT now(),last_seen timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE INDEX sessions_by_user ON app.sessions(user_id);
CREATE INDEX session_expiry ON app.sessions(expires_at);
CREATE TABLE app.limits (
 bucket text PRIMARY KEY, until_at timestamptz NOT NULL, attempts integer NOT NULL
);
CREATE INDEX limit_expiry ON app.limits(until_at);
CREATE TABLE app.audit_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor uuid REFERENCES app.users,
 action text NOT NULL, target text NOT NULL, reason text, request_id uuid NOT NULL,
 correlation_id uuid NOT NULL, result text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX audit_actor ON app.audit_events(actor,id DESC);
CREATE INDEX audit_request ON app.audit_events(request_id);
CREATE TABLE app.commands (
 identity text PRIMARY KEY, actor uuid NOT NULL REFERENCES app.users, action text NOT NULL,
 digest text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), status integer, response jsonb,
 job_id uuid UNIQUE, completed_at timestamptz, CHECK((status IS NULL)=(response IS NULL))
);
CREATE TABLE app.failed_deliveries (
 id uuid PRIMARY KEY, consumer text NOT NULL,topic text NOT NULL,partition_no integer NOT NULL,
 source_offset bigint NOT NULL,code text NOT NULL, payload_ref text NOT NULL,
 status text NOT NULL DEFAULT 'QUARANTINED' CHECK(status IN ('QUARANTINED','RESOLVED')),
 created_at timestamptz NOT NULL, UNIQUE(consumer,topic,partition_no,source_offset)
);
CREATE INDEX failure_status ON app.failed_deliveries(status,created_at DESC,id DESC);
CREATE TABLE app.replay_requests (
 id uuid PRIMARY KEY, failure_id uuid NOT NULL REFERENCES app.failed_deliveries, actor uuid NOT NULL REFERENCES app.users,
 reason text NOT NULL, result text NOT NULL, request_id uuid NOT NULL, at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON app.users, app.roles, app.user_roles TO ops;
GRANT SELECT,INSERT ON app.audit_events,app.sessions,app.limits,app.commands,app.failed_deliveries,app.replay_requests TO ops;
GRANT UPDATE(last_seen,revoked_at),DELETE ON app.sessions TO ops;
GRANT UPDATE(attempts,until_at),DELETE ON app.limits TO ops;
GRANT UPDATE(status,response,job_id,completed_at) ON app.commands TO ops;
GRANT UPDATE(status) ON app.failed_deliveries TO ops;
