-- Rollback: 0010_kitchen_tickets
-- Remove ticket items before their parent ticket aggregates.

BEGIN;

DROP TABLE kitchen_ticket_items;
DROP TABLE kitchen_tickets;

COMMIT;
