# The items this module exports: unique ids with the s3_ prefix, the fields of a
# checklist specification's items, and each item applying only to its own delete
# slug. The module has no provider: nothing reaches an API.
# Run with `tofu init -backend=false && tofu test`.

run "ids_are_unique_and_prefixed" {
  command = plan

  assert {
    condition     = length(distinct([for item in output.checklist_items : item.id])) == length(output.checklist_items)
    error_message = "every item id is unique"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : startswith(item.id, "s3_")])
    error_message = "every item id starts with s3_, so a concatenation with other services' items never clashes"
  }
  assert {
    condition     = [for item in output.checklist_items : item.id] == ["s3_confirm_delete", "s3_confirm_delete_folder"]
    error_message = "the module exports the two delete confirmations"
  }
}

run "items_have_the_item_fields" {
  command = plan

  assert {
    condition = alltrue([
      for item in output.checklist_items : alltrue([
        for field in ["id", "type", "behavior", "severity", "title", "description", "applies_when"] : contains(keys(item), field)
      ])
    ])
    error_message = "every item has id, type, behavior, severity, title, description and applies_when"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : can(regex("^[a-z][a-z0-9_]{0,63}$", item.id))])
    error_message = "an item id is a lowercase letter followed by up to 63 lowercase letters, digits or underscores"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : item.type == "manual" && item.behavior == "gate"])
    error_message = "both items are manual gates: a person confirms each delete"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : contains(["critical", "major", "minor", "info"], item.severity)])
    error_message = "severity is critical, major, minor or info"
  }
  assert {
    condition     = length(regexall(":null", jsonencode(output.checklist_items))) == 0
    error_message = "no item sends a null field"
  }
}

run "each_item_applies_only_to_its_own_slug" {
  command = plan

  assert {
    condition     = alltrue([for item in output.checklist_items : keys(item.applies_when) == ["action_specification.slug"]])
    error_message = "applies_when reads only the action's slug"
  }
  assert {
    condition = {
      for item in output.checklist_items : item.id => item.applies_when["action_specification.slug"]
      } == {
      s3_confirm_delete        = "delete-object"
      s3_confirm_delete_folder = "delete-folder"
    }
    error_message = "s3_confirm_delete applies to delete-object and s3_confirm_delete_folder to delete-folder"
  }
}

run "severity_reaches_every_item" {
  command = plan

  variables {
    severity = "critical"
  }

  assert {
    condition     = alltrue([for item in output.checklist_items : item.severity == "critical"])
    error_message = "severity is the severity of both items"
  }
}

run "default_severity_is_major" {
  command = plan

  assert {
    condition     = alltrue([for item in output.checklist_items : item.severity == "major"])
    error_message = "without severity both items are major"
  }
}

run "unknown_severity_is_refused" {
  command = plan

  variables {
    severity = "high"
  }

  expect_failures = [var.severity]
}
