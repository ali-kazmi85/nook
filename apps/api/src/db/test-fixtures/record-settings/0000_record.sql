CREATE TABLE "fixture_settings" AS
  SELECT current_setting('lock_timeout') AS "lock", current_setting('statement_timeout') AS "statement";
