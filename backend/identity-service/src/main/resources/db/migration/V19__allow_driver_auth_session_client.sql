ALTER TABLE identity_service.auth_sessions
  DROP CONSTRAINT IF EXISTS auth_sessions_client_check;

ALTER TABLE identity_service.auth_sessions
  ADD CONSTRAINT auth_sessions_client_check
  CHECK (client IN ('admin', 'customer', 'driver'));
