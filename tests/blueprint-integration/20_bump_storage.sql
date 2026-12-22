-- Private objects present in storage for the local run (the Kit ZIP is added by the harness when a scenario needs it).
insert into storage.objects (bucket_id, name) values
  ('pxd-products', 'ai-business-automation-blueprint/v1.0/ProdX_Digital_AI_Business_Automation_Blueprint_v1.0.zip')
on conflict do nothing;
