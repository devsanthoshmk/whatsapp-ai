-- Hard daily bound for the explicit groups.create tool. One conditional D1 write is charged
-- before each private relay attempt, so enabling the tool cannot exceed its self-imposed
-- ceiling. Additive only; the existing counters keep their values.
ALTER TABLE work_daily_usage ADD COLUMN group_tools INTEGER NOT NULL DEFAULT 0;
