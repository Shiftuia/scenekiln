-- Password sign-in (see src/identity/password.ts, password-account.ts,
-- password-routes.ts). Shares accounts/invites with magic-link and OAuth —
-- password is just a third way to authenticate into the same account model,
-- not a separate system (see the card's "not a separate system" rule).

ALTER TABLE accounts ADD COLUMN password_hash TEXT NULL;

-- Holds the confirmed password hash until the email_confirm link is
-- redeemed — a password-registration invite carries the hash itself so no
-- account row (verified or not) is ever created before the email is
-- actually proven (see password-account.ts's doc comment on why the OAuth
-- "unverified squatter" hole must not have a password-flow twin).
ALTER TABLE invites ADD COLUMN password_hash TEXT NULL;

-- invites.purpose already carries 'login' (magic-link) and 'invite'
-- (campaign invite); add the two password-flow purposes to the same table
-- rather than a new one — same token/expiry/single-use mechanics apply.
--   'email_confirm'   — verifies a freshly password-registered account's email.
--   'password_reset'  — forgot-password flow; also verifies email on redemption
--                        (see password-routes.ts) since possessing the link
--                        proves inbox control the same way registration does.
ALTER TABLE invites DROP CONSTRAINT invites_purpose_check;
ALTER TABLE invites ADD CONSTRAINT invites_purpose_check
  CHECK (purpose IN ('login', 'invite', 'email_confirm', 'password_reset'));
