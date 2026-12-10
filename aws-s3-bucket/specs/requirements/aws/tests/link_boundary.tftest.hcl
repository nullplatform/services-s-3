# The permissions role's IAM policy and the links' permissions boundary: with
# link_permissions_boundary_arn set, Put{User,Role}PermissionsBoundary on the link names, only
# with that boundary; without it, none. The provider is mocked: nothing reaches AWS.
# Run with `tofu init -backend=false && tofu test`.

mock_provider "aws" {
  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "123456789012" }
  }
  # A mocked ARN is random text, which the policy attachments refuse.
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::123456789012:policy/mocked" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mocked" }
  }
}

variables {
  cluster_name = "test"
}

run "no_boundary_no_put_boundary" {
  command = plan

  assert {
    condition     = length(regexall("Put(User|Role)PermissionsBoundary", aws_iam_policy.nullplatform_s3_iam[0].policy)) == 0
    error_message = "without a boundary the policy allows no Put*PermissionsBoundary"
  }
  assert {
    condition     = length(jsondecode(aws_iam_policy.nullplatform_s3_iam[0].policy).Statement) == 3
    error_message = "without a boundary the policy keeps its three statements"
  }
}

run "boundary_put_only_with_that_boundary" {
  command = plan

  variables {
    link_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/nullplatform/s3/np-s3-link-boundary"
  }

  assert {
    condition = one([for s in jsondecode(aws_iam_policy.nullplatform_s3_iam[0].policy).Statement : s if try(s.Sid, "") == "LinkBoundary"]) == {
      Sid      = "LinkBoundary"
      Effect   = "Allow"
      Action   = ["iam:PutUserPermissionsBoundary", "iam:PutRolePermissionsBoundary"]
      Resource = ["arn:aws:iam::*:user/np-s3-????????????????", "arn:aws:iam::*:role/np-s3-????????????????"]
      Condition = {
        StringEquals = { "iam:PermissionsBoundary" = "arn:aws:iam::123456789012:policy/nullplatform/s3/np-s3-link-boundary" }
      }
    }
    error_message = "LinkBoundary allows Put*PermissionsBoundary on the link names, conditioned on the boundary"
  }
  assert {
    condition     = length([for s in jsondecode(aws_iam_policy.nullplatform_s3_iam[0].policy).Statement : s if try(s.Sid, "") == "NoLinkBoundaryRemoval" && s.Effect == "Deny"]) == 1
    error_message = "removing a boundary stays denied"
  }
}

run "a_boundary_that_is_not_a_policy_arn_is_refused" {
  command = plan

  variables {
    link_permissions_boundary_arn = "np-s3-link-boundary"
  }

  expect_failures = [var.link_permissions_boundary_arn]
}
