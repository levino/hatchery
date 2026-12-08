# Hetzner Cloud snapshot for hatchery-compute workers (levino/hatchery#10).
#
# Build:   ./build.sh            (or: packer init . && packer build .)
# Result:  a snapshot labelled hatchery.image=worker; put its id into
#          config.json -> "compute": { "image": "<snapshot id>" }.
#
# The snapshot only has to make boot fast. Everything per-machine (root SSH
# key, /work, the ready marker) still comes from the service's cloud-init.

packer {
  required_plugins {
    hcloud = {
      source  = "github.com/hetznercloud/hcloud"
      version = "= 1.8.2"
    }
  }
}

variable "hcloud_token" {
  type        = string
  sensitive   = true
  default     = env("HCLOUD_TOKEN")
  description = "Hetzner Cloud API token (read/write) of the project the workers run in."

  validation {
    condition     = length(var.hcloud_token) > 0
    error_message = "Set HCLOUD_TOKEN (or -var hcloud_token=...)."
  }
}

variable "location" {
  type        = string
  default     = "nbg1"
  description = "Location of the build server. Snapshots are usable in every location of the project."
}

variable "server_type" {
  type        = string
  default     = "cx23"
  description = "Build server type. Cheapest shared x86 type at the time of writing (cx22 successor). The snapshot boots on any x86 type with a disk at least this size."
}

variable "base_image" {
  type    = string
  default = "ubuntu-24.04"
}

variable "snapshot_prefix" {
  type    = string
  default = "hatchery-worker"
}

variable "snapshot_name" {
  type        = string
  default     = ""
  description = "Explicit snapshot name. Empty = <snapshot_prefix>-<UTC timestamp>."
}

variable "prepull_images" {
  type = list(string)
  default = [
    "postgres:16",
    "postgres:17",
    "node:22",
    "node:24",
    "python:3.12-slim",
    "redis:7",
    "mcr.microsoft.com/devcontainers/base:ubuntu",
  ]
}

variable "node_major" {
  type    = string
  default = "22"
}

locals {
  timestamp     = formatdate("YYYYMMDD-hhmmss", timestamp())
  built_date    = formatdate("YYYY-MM-DD", timestamp())
  snapshot_name = var.snapshot_name != "" ? var.snapshot_name : "${var.snapshot_prefix}-${local.timestamp}"
}

source "hcloud" "worker" {
  token         = var.hcloud_token
  location      = var.location
  server_type   = var.server_type
  image         = var.base_image
  ssh_username  = "root"
  snapshot_name = local.snapshot_name

  snapshot_labels = {
    "hatchery.image" = "worker"
    "hatchery.built" = local.built_date
  }

  # The temporary build server must never be mistaken for a worker by the
  # reaper (it filters on hatchery.managed=true), so it carries its own label.
  server_labels = {
    "hatchery.image-build" = "worker"
  }
}

build {
  name    = "hatchery-worker"
  sources = ["source.hcloud.worker"]

  provisioner "shell" {
    script = "${path.root}/provision.sh"
    environment_vars = [
      "PREPULL_IMAGES=${join(" ", var.prepull_images)}",
      "NODE_MAJOR=${var.node_major}",
      "DEBIAN_FRONTEND=noninteractive",
    ]
    # Ubuntu's first-boot cloud-init may still hold the apt lock; the script
    # waits for it itself.
    execute_command = "chmod +x {{ .Path }}; {{ .Vars }} bash {{ .Path }}"
  }

  post-processor "manifest" {
    output     = "${path.root}/manifest.json"
    strip_path = true
  }
}
