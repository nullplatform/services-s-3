variable "agent_role_arn" {
  description = "ARN of the primary nullplatform agent IRSA role allowed to assume this permissions role via sts:AssumeRole, and always a trusted principal of the role's trust policy. Defaults (when empty) to the conventional agent role for the cluster: arn:aws:iam::<account>:role/nullplatform-<cluster_name>-agent-role."
  type        = string
  default     = ""

  validation {
    condition     = var.agent_role_arn == "" || can(regex("^arn:aws:iam::[0-9]{12}:role/.+", var.agent_role_arn))
    error_message = "agent_role_arn must be empty (to use the derived default) or match arn:aws:iam::<account-id>:role/<role-name>"
  }
}

variable "additional_agent_role_arns" {
  description = "Extra IAM role ARNs allowed to assume this permissions role, appended to agent_role_arn in the trust policy. Defaults to none."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for arn in var.additional_agent_role_arns : can(regex("^arn:aws:iam::[0-9]{12}:role/.+", arn))])
    error_message = "each additional_agent_role_arns entry must match arn:aws:iam::<account-id>:role/<role-name>"
  }
}

variable "cluster_name" {
  description = "Name of the cluster where the agent runs. Used to derive default resource names."
  type        = string
}

variable "role_name" {
  description = "Override for the S3 permissions IAM role name. Defaults to nullplatform_{cluster_name}_s3_role."
  type        = string
  default     = ""
}

variable "policies_name_prefix" {
  description = "Override for the IAM policy name prefix. Defaults to nullplatform_{cluster_name}."
  type        = string
  default     = ""
}

variable "iam_create_role" {
  description = "Whether to create the permissions role and its policies. When false, the module produces no resources."
  type        = bool
  default     = true
}

variable "iam_resource_tags_json" {
  description = "Tags to apply to IAM resources created by this module."
  type        = map(string)
  default     = {}
}

variable "link_permissions_boundary_arn" {
  description = "The permissions boundary the aws-s3-bucket service sets on every link user and role (its link_permissions_boundary_arn / LINK_PERMISSIONS_BOUNDARY_ARN). When set, the permissions role may create link principals with exactly this boundary (iam:Put{User,Role}PermissionsBoundary on the np-s3-<16> names, conditioned on iam:PermissionsBoundary). Empty: the service sets no boundary, and no Put*PermissionsBoundary is granted."
  type        = string
  default     = ""

  validation {
    condition     = var.link_permissions_boundary_arn == "" || can(regex("^arn:aws(-us-gov|-cn)?:iam::([0-9]{12}|aws):policy/[A-Za-z0-9+=,.@_/-]+$", var.link_permissions_boundary_arn))
    error_message = "link_permissions_boundary_arn must be empty or an IAM policy ARN: arn:<aws|aws-us-gov|aws-cn>:iam::<account-id>:policy/<name>"
  }
}
