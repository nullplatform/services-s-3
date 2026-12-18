################################################################################
# Example: one checklist and one approval action for several services' actions
#
# An NRN holds one approval action per action and dimensions, evaluated by one
# checklist, and every service action is a service:action:create. So the
# actions of all the services an organization gates share one approval action:
# each service suggests its items (checklist_items), and this stack, which
# belongs to the organization, concatenates the ones it wants, with items of
# its own, into one checklist specification that the approval action evaluates.
#
# Copy it into the stack of your nullplatform layer, source the S3 items from
# git like the Postgres ones, and replace vX.Y.Z with the releases you install.
# The provider reads its API key from NULLPLATFORM_API_KEY.
################################################################################

terraform {
  required_providers {
    nullplatform = {
      source  = "nullplatform/nullplatform"
      version = ">= 0.0.106"
    }
  }
}

variable "nrn" {
  description = "NRN the approval action applies at: the applications' NRN or one above it."
  type        = string
}

module "s3_approval_items" {
  # In your stack: git::https://github.com/nullplatform/services-s-3.git//aws-s3-bucket/specs/checklist?ref=vX.Y.Z
  source = "../.."
}

module "postgres_approval_items" {
  source = "git::https://github.com/nullplatform/services-postgresql-k-8-s.git//postgres-db/specs/checklist?ref=vX.Y.Z"

  # include_change_ticket = false               # no change ticket for destructive statements
  # change_ticket_pattern = "^CHG[0-9]{7}$"     # your tracker's ids
}

locals {
  # Items of the organization's own, with a prefix of their own. This one also
  # asks for the database owner's agreement on statements that only add data,
  # which the service's items leave alone.
  org_items = [
    {
      id              = "org_write_owner_agrees"
      type            = "manual"
      behavior        = "gate"
      severity        = "minor"
      title           = "The database owner agrees"
      description     = "Statements that add data to a shared database need its owner's agreement. Say who agreed."
      require_comment = true
      applies_when = {
        "action_specification.slug" = "run-statement"
        "action.parameters.kind"    = "write"
      }
    },
  ]
}

module "service_actions_checklist" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/checklist?ref=v9.30.0"

  nrn         = var.nrn
  name        = "service-actions"
  description = "Service actions that change data: S3 deletes, destructive SQL statements and the organization's own items."

  definition = {
    execution_trigger = "any_approval"
    items = concat(
      module.s3_approval_items.checklist_items,
      module.postgres_approval_items.checklist_items,
      local.org_items,
    )
  }
}

module "service_actions_approval" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/action?ref=v9.30.0"

  nrn    = var.nrn
  action = "service:action:create"

  checklist = {
    specification_id = module.service_actions_checklist.current_version_id
    # pending: a request whose checklist fails waits, without notifying anyone,
    # until the requester cancels it or asks for a review. manual sends it to
    # the reviewers instead, and deny rejects it.
    on_fail = "pending"
  }
}

# An approval action for service:action:create already at this NRN, created by
# hand? The API refuses a second one with the same NRN and dimensions, so adopt
# it: import the action and its link by the action's id, with module inputs equal
# to what it has today (nrn, dimensions, and its on_checklist_fail as on_fail).
# The plan must not replace the action nor change on_checklist_fail; it links
# the action to the specification above. The specification it evaluated before
# is not managed here, and can be deleted once no action links to it. The
# README of tofu-modules' nullplatform/approvals/action has the whole procedure
# ("Adopting an action that already evaluates a checklist").
#
# import {
#   to = module.service_actions_approval.nullplatform_approval_action.this
#   id = "<approval action id>"
# }
#
# import {
#   to = module.service_actions_approval.nullplatform_approval_action_checklist_specification_association.this
#   id = "<approval action id>"
# }

output "approval_action_id" {
  description = "Id of the approval action for service:action:create."
  value       = module.service_actions_approval.id
}

output "checklist_specification_version_id" {
  description = "Id of the checklist specification version the approval action evaluates."
  value       = module.service_actions_checklist.current_version_id
}
