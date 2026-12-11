-- Direct payments and disbursing by debit card (0014): Finance records a bill it has already paid
-- (by card or bank transfer) as a paid claim against a budget's category, with its payout off the
-- account and receipts optional; an approved claim can be disbursed by card; claims without files
-- can be found and given them later. Run: pnpm supabase test db.
begin;
select no_plan();

create function pg_temp.login(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
end $$;
create function pg_temp.claim(p_description text) returns uuid language sql security definer as $$
  select id from public.claims where description = p_description
$$;
-- A direct payment with sensible defaults; each test changes what it is about.
create function pg_temp.pay(p_desc text, p_by_card boolean default true, p_paid_on date default '2026-02-01',
  p_budget uuid default '0e400000-0000-4000-8000-000000000001', p_category uuid default '0e300000-0000-4000-8000-000000000001',
  p_paths text[] default '{}', p_submission uuid default gen_random_uuid(), p_vendor text default 'Canva',
  p_account uuid default '0e500000-0000-4000-8000-000000000001') returns uuid language sql as $$
  select public.record_direct_payment(p_budget, p_category, p_vendor, p_desc, 1500, p_paid_on, p_by_card,
    p_account, 'CARD-0001', p_paths, p_submission)
$$;

-- f: Finance; l: lead of the division; v: volunteer
insert into auth.users (id, email) values
  ('0e100000-0000-4000-8000-000000000001', 'd-fin@test.local'),
  ('0e100000-0000-4000-8000-000000000002', 'd-lead@test.local'),
  ('0e100000-0000-4000-8000-000000000003', 'd-vol@test.local');
insert into public.members (id, email, name, role) values
  ('0e100000-0000-4000-8000-000000000001', 'd-fin@test.local', 'D Fin', 'finance'),
  ('0e100000-0000-4000-8000-000000000002', 'd-lead@test.local', 'D Lead', 'lead'),
  ('0e100000-0000-4000-8000-000000000003', 'd-vol@test.local', 'D Vol', 'volunteer');
insert into public.divisions (id, name) values ('0e200000-0000-4000-8000-000000000001', 'D Division');
insert into public.division_leads (member_id, division_id) values
  ('0e100000-0000-4000-8000-000000000002', '0e200000-0000-4000-8000-000000000001');
insert into public.categories (id, name, category_group) values
  ('0e300000-0000-4000-8000-000000000001', 'D Software', 'operations'),
  ('0e300000-0000-4000-8000-000000000002', 'D Venue', 'venue_production');
insert into public.budgets (id, name, division_id) values
  ('0e400000-0000-4000-8000-000000000001', 'D Budget', '0e200000-0000-4000-8000-000000000001');
insert into public.budget_categories (budget_id, category_id) values
  ('0e400000-0000-4000-8000-000000000001', '0e300000-0000-4000-8000-000000000001');
insert into public.budget_guidelines (budget_id, category_id, guideline_cents) values
  ('0e400000-0000-4000-8000-000000000001', '0e300000-0000-4000-8000-000000000001', 10000);
insert into public.bank_accounts (id, name, last4) values
  ('0e500000-0000-4000-8000-000000000001', 'D Joint', '2222'),
  ('0e500000-0000-4000-8000-000000000002', 'D Closed', '3333');
insert into public.bank_entries (account_id, kind, amount_cents, entry_date, note, actor_name) values
  ('0e500000-0000-4000-8000-000000000001', 'opening', 100000, '2026-01-01', 'Opening balance', 'D Fin'),
  ('0e500000-0000-4000-8000-000000000002', 'opening', 100000, '2026-01-01', 'Opening balance', 'D Fin');
update public.bank_accounts set active = false where name = 'D Closed';
insert into storage.objects (bucket_id, name) values
  ('receipts', '0e100000-0000-4000-8000-000000000001/x/r.pdf'),
  ('receipts', '0e100000-0000-4000-8000-000000000002/x/r.pdf'),
  ('receipts', '0e100000-0000-4000-8000-000000000003/x/r.pdf');

-- ---------- only Finance ----------
select pg_temp.login('0e100000-0000-4000-8000-000000000002');
select throws_ok($$ select pg_temp.pay('D lead try') $$, '42501', 'Only Finance can do this.', 'leads can''t record direct payments');
select pg_temp.login('0e100000-0000-4000-8000-000000000003');
select throws_ok($$ select pg_temp.pay('D vol try') $$, '42501', 'Only Finance can do this.', 'nor can volunteers');
select throws_ok($$ insert into public.claims (budget_id, category_id, description, amount_cents, attachment_paths, submission_id, direct)
  values ('0e400000-0000-4000-8000-000000000001', '0e300000-0000-4000-8000-000000000001', 'D api direct', 100, '{}', gen_random_uuid(), true) $$,
  '42501', null, 'nobody marks a claim direct through the API');
select throws_ok($$ insert into public.claims (budget_id, category_id, description, amount_cents, attachment_paths,
    payout_type, payout_masked, payout_enc, submission_id, paid_by_card)
  values ('0e400000-0000-4000-8000-000000000001', '0e300000-0000-4000-8000-000000000001', 'D api card', 100,
          array['0e100000-0000-4000-8000-000000000003/x/r.pdf'], 'bank', 'DBS •••• 1', 'v1.a.b.c', gen_random_uuid(), true) $$,
  '42501', null, 'nor paid by card');

-- ---------- what Finance must give ----------
select pg_temp.login('0e100000-0000-4000-8000-000000000001');
select throws_ok($$ select pg_temp.pay('D unprovisioned', p_category => '0e300000-0000-4000-8000-000000000002') $$,
  'P0001', 'This budget doesn''t provide for that category. Choose one of its categories.', 'only a category the budget provisions');
select throws_ok($$ select pg_temp.pay('D no vendor', p_vendor => '  ') $$,
  'P0001', 'Enter who was paid (1 to 120 characters).', 'who was paid is required');
select throws_ok($$ select pg_temp.pay('D closed', p_account => '0e500000-0000-4000-8000-000000000002') $$,
  'P0001', 'That bank account is closed.', 'not from a closed account');
select throws_ok($$ select pg_temp.pay('D early', p_paid_on => '2025-12-31') $$,
  'P0001', 'The date is before D Joint''s opening balance (01 Jan 2026), which already includes it.',
  'not before the account''s opening balance');
select throws_ok($$ select pg_temp.pay('D future', p_paid_on => (now() at time zone 'Asia/Singapore')::date + 1) $$,
  'P0001', 'The date can''t be in the future.', 'not in the future');
select throws_ok($$ select pg_temp.pay('D other files', p_paths => array['0e100000-0000-4000-8000-000000000003/x/r.pdf']) $$,
  '42501', 'Invalid attachment.', 'only Finance''s own uploads');
select throws_ok($$ select pg_temp.pay('D missing file', p_paths => array['0e100000-0000-4000-8000-000000000001/x/nope.pdf']) $$,
  'P0001', 'Upload the file first.', 'only files that were uploaded');

-- ---------- a good one, by card and without receipts ----------
select lives_ok($$ select pg_temp.pay('D Canva monthly', p_submission => '0e600000-0000-4000-8000-000000000001') $$,
  'Finance records a card payment without receipts');
select results_eq(
  $$ select kind::text, status::text, claimant_name, vendor_name, division_id::text, direct, paid_by_card, imported,
            payout_type is null, cardinality(attachment_paths), expense_date::text, payment_reference
     from public.claims where description = 'D Canva monthly' $$,
  $$ values ('invoice', 'paid', 'D Fin', 'Canva', '0e200000-0000-4000-8000-000000000001', true, true, false,
             true, 0, null, 'CARD-0001') $$,
  'it is a paid invoice, recorded by Finance, paid by card, with no payout details or files yet (its paid date is its payment''s)');
select results_eq($$ select amount_cents, entry_date::text, kind::text from public.bank_entries
     where claim_id = pg_temp.claim('D Canva monthly') $$,
  $$ values (-1500::bigint, '2026-02-01', 'payout') $$, 'its payout comes off the account on the paid date');
select is((select balance_cents from public.bank_balances where name = 'D Joint'), 98500::bigint, 'the expected balance follows');
select is((select paid_cents from public.guideline_totals where budget_id = '0e400000-0000-4000-8000-000000000001'), 1500::bigint,
  'and it counts against the guideline');
select results_eq($$ select action, note from public.claim_events where claim_id = pg_temp.claim('D Canva monthly') order by at, id $$,
  $$ values ('paid', 'Debit card · CARD-0001'), ('submitted', null) $$, 'its history shows it paid by card, then recorded');
select is(pg_temp.pay('D Canva monthly', p_submission => '0e600000-0000-4000-8000-000000000001'), pg_temp.claim('D Canva monthly'),
  'a retried request gets the payment already saved');
select is((select count(*) from public.bank_entries where claim_id = pg_temp.claim('D Canva monthly')), 1::bigint,
  'and doesn''t pay it twice');

select lives_ok($$ select pg_temp.pay('D Zoom yearly', false, p_paths => array['0e100000-0000-4000-8000-000000000001/x/r.pdf']) $$,
  'Finance records a bank transfer with its receipt');
select results_eq($$ select paid_by_card, attachment_paths from public.claims where description = 'D Zoom yearly' $$,
  $$ values (false, array['0e100000-0000-4000-8000-000000000001/x/r.pdf']) $$, 'not by card, and with its file');
select lives_ok($$ select pg_temp.pay('D reserve sub', p_budget => (select id from public.budgets where is_reserve)) $$,
  'Finance can pay a bill from the reserve');

-- A Bank correction of its paid date, earlier or later, moves the date its history shows.
select lives_ok($$ select public.edit_bank_entry((select id from public.bank_entries where claim_id = pg_temp.claim('D Canva monthly')),
  null, null, '2026-01-15', null, null, 'Card statement date') $$, 'Finance corrects its paid date to an earlier day');
select is((select (at at time zone 'Asia/Singapore')::date::text from public.claim_events
    where claim_id = pg_temp.claim('D Canva monthly') and action = 'paid'), '2026-01-15',
  'its paid date moves with the payout entry');

-- ---------- the division's lead sees it, the volunteer doesn't ----------
select pg_temp.login('0e100000-0000-4000-8000-000000000002');
select isnt_empty($$ select 1 from public.claims where description = 'D Canva monthly' and direct and paid_by_card $$,
  'the division''s lead sees the direct payment');
select pg_temp.login('0e100000-0000-4000-8000-000000000003');
select is_empty($$ select 1 from public.claims where direct $$, 'a volunteer doesn''t');

-- ---------- receipts afterwards ----------
select pg_temp.login('0e100000-0000-4000-8000-000000000001');
select lives_ok($$ select public.attach_claim_files(pg_temp.claim('D Canva monthly'), array['0e100000-0000-4000-8000-000000000001/x/r.pdf']) $$,
  'Finance attaches the receipt to a direct payment later');
select is((select cardinality(attachment_paths) from public.claims where description = 'D Canva monthly'), 1, 'it now has its file');

-- ---------- an approved claim, disbursed by debit card ----------
select pg_temp.login('0e100000-0000-4000-8000-000000000002');
insert into public.claims (budget_id, category_id, description, amount_cents, attachment_paths, payout_type, payout_masked, payout_enc, submission_id)
values ('0e400000-0000-4000-8000-000000000001', '0e300000-0000-4000-8000-000000000001', 'D lead sub', 2000,
        array['0e100000-0000-4000-8000-000000000002/x/r.pdf'], 'bank', 'DBS •••• 1', 'v1.a.b.c', gen_random_uuid());
select pg_temp.login('0e100000-0000-4000-8000-000000000001');
select throws_ok($$ select * from public.mark_paid(pg_temp.claim('D lead sub'), 'CARD-0002', '0e500000-0000-4000-8000-000000000001', true) $$,
  'P0001', 'Only approved claims can be marked as paid.', 'only once approved');
select lives_ok($$ select public.decide_claim(pg_temp.claim('D lead sub'), true, null) $$, 'Finance approves it');
select results_eq($$ select status::text from public.mark_paid(pg_temp.claim('D lead sub'), 'CARD-0002', '0e500000-0000-4000-8000-000000000001', true) $$,
  $$ values ('paid') $$, 'Finance disburses it by debit card');
select results_eq($$ select status::text, paid_by_card, direct from public.claims where description = 'D lead sub' $$,
  $$ values ('paid', true, false) $$, 'it is paid by card, and still the lead''s claim');
select is((select note from public.claim_events where claim_id = pg_temp.claim('D lead sub') and action = 'paid'),
  'Debit card · CARD-0002', 'its history says it was paid by card');
select is((select amount_cents from public.bank_entries where claim_id = pg_temp.claim('D lead sub')), -2000::bigint,
  'and it comes off the account');

-- ---------- a claim already paid by transfer, corrected to paid by card ----------
insert into public.claims (budget_id, category_id, description, amount_cents, attachment_paths, payout_type, payout_masked, payout_enc, submission_id)
select '0e400000-0000-4000-8000-000000000001', '0e300000-0000-4000-8000-000000000001', 'D fin transfer', 3000,
       array['0e100000-0000-4000-8000-000000000001/x/r.pdf'], 'bank', 'DBS •••• 1', 'v1.a.b.c', gen_random_uuid();
select throws_ok($$ select public.set_paid_by_card(pg_temp.claim('D fin transfer'), true, 'Paid by card in fact') $$,
  'P0001', 'Only a claim already paid can have how it was paid corrected.', 'not before it is paid');
select lives_ok($$ select public.decide_claim(pg_temp.claim('D fin transfer'), true, null) $$, 'Finance approves its own claim');
select lives_ok($$ select * from public.mark_paid(pg_temp.claim('D fin transfer'), 'TXN-0003', '0e500000-0000-4000-8000-000000000001') $$,
  'and records it as paid by transfer');
select throws_ok($$ select public.set_paid_by_card(pg_temp.claim('D fin transfer'), false, 'No change') $$,
  'P0001', 'Nothing has changed.', 'a correction must change something');
select throws_ok($$ select public.set_paid_by_card(pg_temp.claim('D fin transfer'), true, ' x ') $$,
  'P0001', 'Give a reason for the correction (3 to 300 characters).', 'and give a reason');
select lives_ok($$ select public.set_paid_by_card(pg_temp.claim('D fin transfer'), true, 'Statement shows the card paid') $$,
  'Finance corrects a paid claim to paid by card');
select results_eq($$ select status::text, paid_by_card from public.claims where description = 'D fin transfer' $$,
  $$ values ('paid', true) $$, 'it is still paid, now by card');
select is((select note from public.claim_events where claim_id = pg_temp.claim('D fin transfer') and action = 'edited'),
  'Corrected to paid by debit card: Statement shows the card paid', 'its history keeps the correction and why');
select is((select amount_cents from public.bank_entries where claim_id = pg_temp.claim('D fin transfer')), -3000::bigint,
  'its payout is unchanged');
select lives_ok($$ select public.set_paid_by_card(pg_temp.claim('D Zoom yearly'), true, 'Card, not transfer') $$,
  'a direct payment can be corrected too');
select lives_ok($$ select public.set_paid_by_card(pg_temp.claim('D Zoom yearly'), false, 'Undo: it was a transfer') $$,
  'and corrected back');
select pg_temp.login('0e100000-0000-4000-8000-000000000002');
select throws_ok($$ select public.set_paid_by_card(pg_temp.claim('D lead sub'), false, 'Lead tries') $$,
  '42501', 'Only Finance can do this.', 'only Finance corrects how a claim was paid');
select pg_temp.login('0e100000-0000-4000-8000-000000000001');

-- ---------- claims without files, for the Missing attachments page ----------
select results_eq($$ select description from public.claims where cardinality(attachment_paths) = 0 order by description $$,
  $$ values ('D reserve sub') $$, 'Finance finds the claims still without files');

select * from finish();
rollback;
