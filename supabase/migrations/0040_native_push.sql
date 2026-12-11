-- Notifications in the App Store / Google Play app. The phone app cannot use web push: it registers
-- with Apple (APNs) on the iPhone and with Google (FCM) on Android, and gets a device token instead of
-- a web push subscription. The token is kept next to the web subscriptions, as 'ios:<token>' or
-- 'android:<token>', so everything that asks whether someone can get notifications (has_push, the admin
-- device count, removing a banned user's devices) sees both kinds.

alter table public.push_subscriptions
  add column platform text not null default 'web' check (platform in ('web', 'ios', 'android')),
  alter column p256dh drop not null,
  alter column auth drop not null;

alter table public.push_subscriptions
  add constraint push_subscriptions_keys check (platform <> 'web' or (p256dh is not null and auth is not null));

-- A phone can move between accounts, so the token is re-assigned on save.
create function public.save_device_token(token text, platform text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if platform not in ('ios', 'android') then
    raise exception 'unknown platform %', platform;
  end if;
  if token is null or length(token) not between 32 and 4096 then
    raise exception 'bad device token';
  end if;
  insert into push_subscriptions (endpoint, user_id, platform)
  values (platform || ':' || token, auth.uid(), platform)
  on conflict (endpoint) do update set user_id = excluded.user_id;
end
$$;

revoke execute on function public.save_device_token(text, text) from public, anon;
grant execute on function public.save_device_token(text, text) to authenticated;
