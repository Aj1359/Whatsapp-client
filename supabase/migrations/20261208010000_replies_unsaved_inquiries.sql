-- Allow replying to unsaved inbound inquiries before saving to contacts,
-- and store WhatsApp sender profile name on inbound messages.
alter table outbound_replies alter column contact_id drop not null;
alter table inbound_messages add column if not exists from_name text;
