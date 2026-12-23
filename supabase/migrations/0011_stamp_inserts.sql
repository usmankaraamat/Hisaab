-- The sync cursor pages on `updated_at`, so that column has to say when the
-- *server* last saw a row. The trigger from 0001 fired on update only, and an
-- insert kept the timestamp the device sent: an entry typed at 9:00 and synced
-- at 13:00 landed behind the cursor of any device that had synced in between,
-- and that device never received it.
drop trigger if exists transactions_touch_updated_at on transactions;
create trigger transactions_touch_updated_at
  before insert or update on transactions
  for each row execute function touch_updated_at();
