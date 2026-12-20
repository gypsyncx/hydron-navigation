-- Yetkiler: giriş yapmış kullanıcılar tablolara erişir (satırları yukarıdaki kurallar süzer)
grant usage on schema public to authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, delete on public.groups to authenticated;
grant select, delete on public.group_members to authenticated;
grant select, insert, update, delete on public.positions to authenticated;
revoke execute on function public.join_group(text) from public, anon;
grant execute on function public.join_group(text) to authenticated;
revoke execute on function public.shares_group(uuid, uuid) from public, anon;
grant execute on function public.shares_group(uuid, uuid) to authenticated;
