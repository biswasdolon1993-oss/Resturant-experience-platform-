-- Rollback: 0013_assistance_and_waiter_tasks

BEGIN;

DROP TABLE waiter_tasks;
DROP TABLE assistance_requests;

COMMIT;
