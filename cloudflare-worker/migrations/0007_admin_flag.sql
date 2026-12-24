-- Admins are a flag on the account (2026-12-24), no longer "any account whose email is in ADMIN_EMAILS":
-- emails aren't verified, so anyone could have signed up with an admin's address before they did.
-- On the first run after this migration, existing accounts whose email is in ADMIN_EMAILS get the flag once
-- (settings key 'admins_from_emails'); after that only the owner or the master key can change it on /admin.
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
