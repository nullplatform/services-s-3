################################################################################
# aws-s3-bucket service — suggested approval checklist items
#
# An optional catalog of checklist items for the service's write actions (the
# S3 browser's two deletes), in the item format of a checklist specification's
# definition.items. The service runs without it: a checklist is the
# organization's policy, so the organization picks the items it wants and
# composes its own checklist. The module creates nothing, no checklist
# specification and no approval action: an NRN holds one approval action per
# action and dimensions, evaluated by one checklist, so the organization's stack
# concatenates these items with other services' and its own and passes them to
# tofu-modules' nullplatform/approvals/checklist and nullplatform/approvals/action.
#
# Every id starts with "s3_" and every item applies only to its own action slug,
# so the list can be concatenated with other services' items without a clash.
# Each delete slug has its own gate item: a checklist whose items all do not
# apply approves by itself, so a slug without an item would run unconfirmed.
################################################################################

locals {
  checklist_items = [
    {
      id          = "s3_confirm_delete"
      type        = "manual"
      behavior    = "gate"
      severity    = var.severity
      title       = "Confirm the file can be deleted"
      description = "Deleting removes the file from the bucket for every application that uses it. Check the key in the request before approving."
      applies_when = {
        "action_specification.slug" = "delete-object"
      }
    },
    {
      id          = "s3_confirm_delete_folder"
      type        = "manual"
      behavior    = "gate"
      severity    = var.severity
      title       = "Confirm the folder can be deleted"
      description = "Deleting a folder removes every file under its prefix, subfolders included, for every application that uses the bucket. Check the prefix in the request before approving."
      applies_when = {
        "action_specification.slug" = "delete-folder"
      }
    },
  ]
}
