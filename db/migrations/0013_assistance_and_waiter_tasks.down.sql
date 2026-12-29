-- Rollback: 0013_assistance_and_waiter_tasks

BEGIN;

DROP TRIGGER waiter_task_events_no_truncate ON waiter_task_events;
DROP TRIGGER waiter_task_events_no_mutation ON waiter_task_events;
DROP TRIGGER assistance_request_events_no_truncate ON assistance_request_events;
DROP TRIGGER assistance_request_events_no_mutation ON assistance_request_events;
DROP FUNCTION reject_assistance_task_history_mutation();

DROP TABLE waiter_task_events;
DROP TABLE assistance_request_events;
DROP TABLE waiter_tasks;
DROP TABLE assistance_requests;

COMMIT;
