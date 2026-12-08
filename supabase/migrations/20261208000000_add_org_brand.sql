-- Multi-brand isolation column for shared ReachFlow + GrowthFlow database
alter table organizations add column if not exists brand text not null default 'reachflow';
alter table organizations drop constraint if exists organizations_brand_check;
alter table organizations add constraint organizations_brand_check check (brand in ('reachflow', 'growthflow'));
create index if not exists organizations_brand_idx on organizations (brand);
