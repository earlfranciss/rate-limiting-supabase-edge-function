create table rate_limits (
  key_hash text not null,
  window_start timestamptz not null,
  request_count int not null default 1,
  primary key (key_hash, window_start)
);