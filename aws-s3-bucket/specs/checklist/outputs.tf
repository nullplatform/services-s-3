output "checklist_items" {
  description = "Checklist items for delete-object and delete-folder, in the format of a checklist specification's definition.items. Concatenate them with other services' items into the definition of tofu-modules' nullplatform/approvals/checklist."
  value       = local.checklist_items
}
