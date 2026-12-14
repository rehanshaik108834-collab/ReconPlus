-- Database owners manage DDL. Application roles receive only explicit object grants.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA app;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
