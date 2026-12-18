variable "severity" {
  description = "Severity of the two delete confirmations: critical, major, minor or info. Defaults to major."
  type        = string
  default     = "major"
  nullable    = false

  validation {
    condition     = contains(["critical", "major", "minor", "info"], var.severity)
    error_message = "severity must be critical, major, minor or info."
  }
}
