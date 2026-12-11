-- Part 14: direct payments, and disbursing by debit card.
--
-- A direct payment is a bill Finance has already paid itself, by Normal's debit card or a bank
-- transfer (a subscription, say): recorded like a claim, against a budget and one of the
-- categories it provisions, but already paid. record_direct_payment writes the paid claim
-- (claimant: the Finance member who records it, kind 'invoice', the shop or service as its vendor)
-- and its payout entry on the account the money left, in one transaction. Like an imported claim
-- (0005), it carries no payout details and may start without receipts: Finance attaches them later
-- (attach_claim_files), and the Missing attachments page lists every claim still without any.
--
-- An approved claim may also be disbursed by debit card (mark_paid's p_by_card): Finance paid the
-- shop or vendor with the card instead of transferring the money. claims.paid_by_card says so,
-- whoever reads the claim sees it, and its email says so. A claim already paid can be corrected to
-- (or back from) paid by card with set_paid_by_card, with a reason its history keeps.

alter table public.claims add column direct boolean not null default false;
alter table public.claims add column paid_by_card boolean not null default false;
alter table public.claims add constraint claims_direct_is_paid_invoice
  check (not direct or (status = 'paid' and kind = 'invoice' and not imported));
alter table public.claims add constraint claims_card_is_paid check (not paid_by_card or status = 'paid');

-- Direct payments, like imported claims, may have no files and no payout details yet.
alter table public.claims drop constraint claims_attachment_paths_check;
alter table public.claims add constraint claims_attachment_paths_check
  check (cardinality(attachment_paths) <= 5 and (imported or direct or cardinality(attachment_paths) >= 1));
alter table public.claims drop constraint claims_payout_present;
alter table public.claims add constraint claims_payout_present
  check (imported or direct or (payout_type is not null and payout_masked is not null and payout_enc is not null));

-- The Missing attachments page: claims without a file.
create index claims_no_files_idx on public.claims (created_at) where cardinality(attachment_paths) = 0;

-- Everyone who reads claims reads both flags; nobody sets either through the API (no insert grant).
grant select (direct, paid_by_card) on public.claims to authenticated;

-- A direct payment is inserted by record_direct_payment, which has already checked and filled
-- everything itself; the trigger (0005) only makes sure that is who is inserting it.
create or replace function private.claims_before_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_me public.members := private.me();
  v_budget public.budgets;
  v_path text;
begin
  if new.imported or new.direct then
    if v_me.id is null or v_me.role <> 'finance' then
      raise exception 'Only Finance can import claims or record direct payments.' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.paid_by_card then
    raise exception 'Only Finance records how a claim was paid.' using errcode = '42501';
  end if;
  if v_me.id is null then
    raise exception 'Your account is not active.' using errcode = '42501';
  end if;
  if new.kind = 'invoice' and v_me.role = 'volunteer' then
    raise exception 'Only division leads and Finance can submit vendor invoices.' using errcode = '42501';
  end if;

  -- FOR SHARE: a concurrent move of this budget to another division waits for this claim, then
  -- budgets_before_update sees it and refuses; or the move goes first and this claim takes the new one.
  select * into v_budget from public.budgets b where b.id = new.budget_id for share;
  if v_budget.id is null or not v_budget.active then
    raise exception 'That budget is not open for claims.';
  end if;
  -- FOR SHARE: the category can't be unprovisioned until this claim is in (then the foreign key
  -- keeps it).
  perform 1 from public.budget_categories bc
   where bc.budget_id = new.budget_id and bc.category_id = new.category_id for share;
  if not found or not exists (select 1 from public.categories c where c.id = new.category_id and c.active) then
    raise exception 'This budget doesn''t provide for that category. Choose one of its categories.';
  end if;
  if new.expense_date > private.sg_today() then
    raise exception 'The purchase date can''t be in the future.';
  end if;
  if new.payout_type is null or new.payout_masked is null or new.payout_enc is null then
    raise exception 'Enter your payout details.';
  end if;

  foreach v_path in array new.attachment_paths loop
    if v_path not like v_me.id::text || '/%' or v_path like '%..%' then
      raise exception 'Invalid attachment.' using errcode = '42501';
    end if;
    if not exists (select 1 from storage.objects o where o.bucket_id = 'receipts' and o.name = v_path) then
      raise exception 'Upload the receipt first.';
    end if;
  end loop;

  new.claimant_id := v_me.id;
  new.claimant_name := v_me.name;
  new.division_id := v_budget.division_id;
  new.status := case when v_me.role = 'volunteer' then 'pending_review' else 'pending_finance' end;
  new.rejection_reason := null;
  new.payment_reference := null;
  new.created_at := now();
  new.updated_at := now();
  return new;
end $$;
revoke all on function private.claims_before_insert() from public, authenticated;

-- ---------------------------------------------------------------------------------------------
-- Records a bill Finance has already paid: a paid claim against the budget and category, and its
-- payout entry on the account it was paid from, dated the day it was paid. Files are optional and
-- must be the caller's own uploads. p_submission_id comes from the form, so a retried request
-- can't record it twice: it gets the payment already saved. Returns the claim's id.
-- ---------------------------------------------------------------------------------------------
create function public.record_direct_payment(p_budget uuid, p_category uuid, p_vendor text, p_description text,
  p_amount_cents bigint, p_paid_on date, p_by_card boolean, p_account uuid, p_reference text,
  p_paths text[], p_submission_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_me public.members := private.finance_me();
  v_budget public.budgets;
  v_account public.bank_accounts;
  v_vendor text := btrim(coalesce(p_vendor, ''));
  v_desc text := btrim(coalesce(p_description, ''));
  v_ref text := btrim(coalesce(p_reference, ''));
  v_paths text[] := coalesce(p_paths, '{}');
  v_path text;
  v_claim uuid;
begin
  if p_submission_id is null then
    raise exception 'Something went wrong. Reload the page and try again.';
  end if;
  -- FOR SHARE, as claims_before_insert: the budget can't move division, nor the category be
  -- unprovisioned, while this claim takes them.
  select * into v_budget from public.budgets b where b.id = p_budget for share;
  if v_budget.id is null or not v_budget.active then
    raise exception 'That budget is not open for claims.';
  end if;
  perform 1 from public.budget_categories bc where bc.budget_id = p_budget and bc.category_id = p_category for share;
  if not found or not exists (select 1 from public.categories c where c.id = p_category and c.active) then
    raise exception 'This budget doesn''t provide for that category. Choose one of its categories.';
  end if;
  if length(v_vendor) not between 1 and 120 then
    raise exception 'Enter who was paid (1 to 120 characters).';
  end if;
  if length(v_desc) not between 3 and 500 then
    raise exception 'Add a description (3 to 500 characters).';
  end if;
  if p_amount_cents is null or p_amount_cents <= 0 or p_amount_cents > 100000000 then
    raise exception 'Enter a valid amount.';
  end if;
  if p_paid_on is null then
    raise exception 'Enter the date it was paid.';
  end if;
  if p_by_card is null then
    raise exception 'Choose how it was paid.';
  end if;
  if length(v_ref) not between 3 and 100 then
    raise exception 'Enter the bank transaction reference.';
  end if;
  v_account := private.active_account(p_account);
  perform private.check_entry_date(v_account, p_paid_on);
  if cardinality(v_paths) > 5 then
    raise exception 'A claim can have at most 5 files.';
  end if;
  foreach v_path in array v_paths loop
    if v_path not like v_me.id::text || '/%' or v_path like '%..%' then
      raise exception 'Invalid attachment.' using errcode = '42501';
    end if;
    if not exists (select 1 from storage.objects o where o.bucket_id = 'receipts' and o.name = v_path) then
      raise exception 'Upload the file first.';
    end if;
  end loop;

  begin
    insert into public.claims (kind, status, claimant_id, claimant_name, division_id, budget_id, category_id,
      description, amount_cents, expense_date, vendor_name, attachment_paths, payment_reference, submission_id,
      direct, paid_by_card, created_at, updated_at)
    values ('invoice', 'paid', v_me.id, v_me.name, v_budget.division_id, v_budget.id, p_category,
      v_desc, p_amount_cents, null, v_vendor, v_paths, v_ref, p_submission_id,
      true, p_by_card, now(), now())
    returning id into v_claim;
  exception when unique_violation then
    -- The same form sent again (its answer was lost, say): this submission is already saved, so
    -- answer with it rather than record it twice or refuse. Another claim with this id is an error.
    select c.id into v_claim from public.claims c
     where c.claimant_id = v_me.id and c.submission_id = p_submission_id and c.direct;
    if v_claim is null then
      raise exception 'This payment has already been recorded.';
    end if;
    return v_claim;
  end;
  -- claims_after_insert has logged it as submitted (recorded) now; it was paid on p_paid_on, which
  -- its 'paid' event and payout entry keep (no expense_date: a Bank correction of the date moves
  -- both, as edit_bank_entry does, and an expense_date would hold it back).
  insert into public.claim_events (claim_id, actor_id, actor_name, action, note, at)
  values (v_claim, v_me.id, v_me.name, 'paid', case when p_by_card then 'Debit card · ' else 'Bank transfer · ' end || v_ref,
    private.on_day(now(), p_paid_on));
  insert into public.bank_entries (account_id, kind, amount_cents, entry_date, note, claim_id, actor_id, actor_name)
  values (v_account.id, 'payout', -p_amount_cents, p_paid_on, left(v_me.name || ' · ' || v_ref, 300),
    v_claim, v_me.id, v_me.name);
  return v_claim;
end $$;

-- ---------------------------------------------------------------------------------------------
-- mark_paid (0004), now also by debit card: Finance paid the shop or vendor with the card instead
-- of transferring the money. Either way the claim is paid and its payout comes off the account.
-- ---------------------------------------------------------------------------------------------
drop function public.mark_paid(uuid, text, uuid);
create function public.mark_paid(p_claim uuid, p_reference text, p_account uuid, p_by_card boolean default false)
returns table (claimant_id uuid, claimant_name text, amount_cents bigint, budget_name text, status public.claim_status)
language plpgsql security definer set search_path = '' as $$
declare
  v_me public.members;
  v_claim public.claims;
  v_account public.bank_accounts;
  v_ref text := btrim(coalesce(p_reference, ''));
  v_card boolean := coalesce(p_by_card, false);
begin
  v_me := private.me();
  if v_me.id is null or v_me.role <> 'finance' then
    raise exception 'Only Finance can record payments.' using errcode = '42501';
  end if;
  select * into v_claim from public.claims c where c.id = p_claim for update;
  if v_claim.id is null then
    raise exception 'Claim not found.' using errcode = 'P0002';
  end if;
  if v_claim.status <> 'approved' then
    raise exception 'Only approved claims can be marked as paid.';
  end if;
  if length(v_ref) < 3 or length(v_ref) > 100 then
    raise exception 'Enter the bank transaction reference.';
  end if;
  v_account := private.active_account(p_account);

  update public.claims c set status = 'paid', payment_reference = v_ref, paid_by_card = v_card, updated_at = now()
   where c.id = v_claim.id;
  insert into public.claim_events (claim_id, actor_id, actor_name, action, note)
  values (v_claim.id, v_me.id, v_me.name, 'paid', case when v_card then 'Debit card · ' else '' end || v_ref);
  insert into public.bank_entries (account_id, kind, amount_cents, entry_date, note, claim_id, actor_id, actor_name)
  values (v_account.id, 'payout', -v_claim.amount_cents, private.sg_today(),
          left(v_claim.claimant_name || ' · ' || v_ref, 300), v_claim.id, v_me.id, v_me.name);

  return query
    select v_claim.claimant_id, v_claim.claimant_name, v_claim.amount_cents, b.name, 'paid'::public.claim_status
    from public.budgets b where b.id = v_claim.budget_id;
end $$;

-- ---------------------------------------------------------------------------------------------
-- attach_claim_files (0005): receipts can be added later to any claim allowed to start without
-- them, imported claims and direct payments.
-- ---------------------------------------------------------------------------------------------
create or replace function public.attach_claim_files(p_claim uuid, p_paths text[])
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_me public.members := private.finance_me();
  v_claim public.claims;
  v_path text;
begin
  select * into v_claim from public.claims c where c.id = p_claim for update;
  if v_claim.id is null then
    raise exception 'Claim not found.' using errcode = 'P0002';
  end if;
  if not (v_claim.imported or v_claim.direct) then
    raise exception 'Only imported claims and direct payments can have files added later.';
  end if;
  if coalesce(cardinality(p_paths), 0) = 0 or cardinality(v_claim.attachment_paths) + cardinality(p_paths) > 5 then
    raise exception 'A claim can have at most 5 files.';
  end if;
  foreach v_path in array p_paths loop
    if v_path not like v_me.id::text || '/%' or v_path like '%..%' then
      raise exception 'Invalid attachment.' using errcode = '42501';
    end if;
    if not exists (select 1 from storage.objects o where o.bucket_id = 'receipts' and o.name = v_path) then
      raise exception 'Upload the file first.';
    end if;
  end loop;
  update public.claims c set attachment_paths = c.attachment_paths || p_paths, updated_at = now() where c.id = p_claim;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Corrects how a claim already paid was paid: by Normal's debit card, or not (a transfer). For a
-- claim recorded as reimbursed or settled by transfer that the card in fact paid (an imported one
-- too), and back again if that was a mistake. Finance only, always with a reason, which the claim's
-- history keeps as an 'edited' event (as ledger corrections do, 0009). The amount, date and account
-- are corrected on the Bank page (edit_bank_entry), not here.
-- ---------------------------------------------------------------------------------------------
create function public.set_paid_by_card(p_claim uuid, p_by_card boolean, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_me public.members := private.finance_me();
  v_claim public.claims;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  select * into v_claim from public.claims c where c.id = p_claim for update;
  if v_claim.id is null then
    raise exception 'Claim not found.' using errcode = 'P0002';
  end if;
  if v_claim.status <> 'paid' then
    raise exception 'Only a claim already paid can have how it was paid corrected.';
  end if;
  if p_by_card is null then
    raise exception 'Choose how it was paid.';
  end if;
  if v_claim.paid_by_card = p_by_card then
    raise exception 'Nothing has changed.';
  end if;
  if length(v_reason) not between 3 and 300 then
    raise exception 'Give a reason for the correction (3 to 300 characters).';
  end if;
  update public.claims c set paid_by_card = p_by_card, updated_at = now() where c.id = v_claim.id;
  -- The account is never named here: the claim's history is the claimant's to see.
  insert into public.claim_events (claim_id, actor_id, actor_name, action, note)
  values (v_claim.id, v_me.id, v_me.name, 'edited',
    case when p_by_card then 'Corrected to paid by debit card: ' else 'Corrected to paid by transfer: ' end || v_reason);
end $$;

revoke all on function public.record_direct_payment(uuid, uuid, text, text, bigint, date, boolean, uuid, text, text[], uuid),
  public.mark_paid(uuid, text, uuid, boolean),
  public.set_paid_by_card(uuid, boolean, text),
  public.attach_claim_files(uuid, text[]) from public, anon;
grant execute on function public.record_direct_payment(uuid, uuid, text, text, bigint, date, boolean, uuid, text, text[], uuid),
  public.mark_paid(uuid, text, uuid, boolean),
  public.set_paid_by_card(uuid, boolean, text),
  public.attach_claim_files(uuid, text[]) to authenticated;
