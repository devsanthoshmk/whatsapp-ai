ALTER TABLE work_pi_jobs ADD COLUMN failure_detail TEXT
  CHECK (failure_detail IS NULL OR (
    state = 'failed' AND length(CAST(failure_detail AS BLOB)) <= 512 AND json_valid(failure_detail)
  ));
