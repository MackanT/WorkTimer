-- WorkTimer 6.4.0: a sign-in no longer uses up a user id.
--
-- 0004's app_sign_in ran `insert ... on conflict (bk_user) do nothing` on
-- every sign-in. The identity default is drawn before the conflict is found,
-- so each sign-in of an existing user used up a users.key_user value (and the
-- owner's takeover of user 1 used one as well). Now the user is looked up
-- first and inserted only when missing; the insert keeps `on conflict do
-- nothing` for two first sign-ins of one identity at the same moment.
--
-- Everything else is 0004's, unchanged: the owner's takeover of user 1 while
-- it is still 'local', the email update, the refusal of a disabled user (read
-- on every sign-in, nothing cached). `create or replace` with the same
-- signature keeps the function's owner (worktimer_signin) and its grants.

create or replace function app_sign_in(p_bk_user text, p_email text, p_display_name text,
                                       p_claim_local boolean default false)
    returns integer
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    as $$
declare
    k integer;
    enabled boolean;
begin
    if coalesce(btrim(p_bk_user), '') = '' or p_bk_user = 'local' then
        raise exception 'a sign-in needs an identity' using errcode = 'invalid_parameter_value';
    end if;
    select key_user into k from users where bk_user = p_bk_user;
    if k is null and p_claim_local then
        update users
        set bk_user = p_bk_user,
            email = coalesce(p_email, email),
            display_name = coalesce(p_display_name, display_name)
        where key_user = 1 and bk_user = 'local'
        returning key_user into k;
    end if;
    if k is null then
        insert into users (bk_user, email, display_name)
        values (p_bk_user, p_email, p_display_name)
        on conflict (bk_user) do nothing;
    end if;
    update users set email = p_email
    where bk_user = p_bk_user and p_email is not null and email is distinct from p_email;
    select key_user, is_enabled into strict k, enabled from users where bk_user = p_bk_user;
    if not enabled then
        raise exception 'user % is disabled', k using errcode = 'insufficient_privilege';
    end if;
    return k;
end
$$;
