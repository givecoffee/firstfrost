-- Least privilege for the API's login role (ff_app).
--
-- 01-roles.sh grants ff_app UPDATE on every column of every table through default
-- privileges. On users that includes role, so one bug or one SQL injection in the API
-- would be enough to make any account an admin. The API only ever updates
-- users.last_login_at and sessions.expires_at, so that's all it keeps.
-- Changing a role is an operator task: `pnpm admin:promote` connects as ff_migrator.

REVOKE UPDATE ON users FROM ff_app;
GRANT UPDATE (last_login_at) ON users TO ff_app;

REVOKE UPDATE ON sessions FROM ff_app;
GRANT UPDATE (expires_at) ON sessions TO ff_app;
