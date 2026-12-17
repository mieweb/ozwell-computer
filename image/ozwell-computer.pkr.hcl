# ozwell-computer images from one set of provisioning scripts.
#
#   scripts/*.sh     shared by every artifact: Node.js, the desktop packages from .fpm,
#                    the .deb, Firefox policies and sudo
#   scripts/vm/*.sh  VM images: systemd drop-ins, hibernation, a smoke test, cleanup
#
# Today this builds the AMI (`make ami`). The scripts take their inputs from OZC_SRC, so
# other targets can run the same ones: a Dockerfile RUN with a bind mount for the OCI
# image, a qemu source for libvirt, an LXC rootfs.

packer {
  required_plugins {
    amazon = {
      source  = "github.com/hashicorp/amazon"
      version = "~> 1.3"
    }
  }
}

variable "version" {
  type        = string
  description = "Package version (./package-version deb); goes in the AMI name and tags."
  default     = "0.0.0"
}

variable "deb" {
  type        = string
  description = "The ozwell-computer .deb to install (make image-deb)."
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "aws_instance_type" {
  type        = string
  description = "Instance type for the build only."
  default     = "t3a.large"
}

variable "aws_root_gib" {
  type        = number
  description = "Root volume size. Holds the system (about 4 GiB), the swap file and the user's files."
  default     = 30
}

variable "swap_gib" {
  type        = number
  description = "Swap file baked into the image: at least the RAM of the instance types computers use, so they can hibernate from their first boot."
  default     = 8
}

variable "tags" {
  type        = map(string)
  description = "Extra tags for the AMI, its snapshot and the build instance."
  default     = {}
}

locals {
  stage = "/tmp/ozwell-computer"
  repo  = "${path.root}/.."
  # AMI names allow letters, digits and ( ) [ ] . / - ' @ _ and spaces; versions can have + and ~.
  name = "ozwell-computer-${regex_replace(var.version, "[^0-9A-Za-z._-]", "-")}-${formatdate("YYYYMMDDhhmmss", timestamp())}"
  tags = merge({
    Name    = local.name
    Project = "ozwell-computer"
    Version = var.version
  }, var.tags)
}

source "amazon-ebs" "debian" {
  region          = var.aws_region
  instance_type   = var.aws_instance_type
  ami_name        = local.name
  ami_description = "ozwell-computer ${var.version} on Debian 13"

  source_ami_filter {
    owners      = ["136693071363"] # Debian
    most_recent = true
    filters = {
      name                = "debian-13-amd64-*"
      architecture        = "x86_64"
      root-device-type    = "ebs"
      virtualization-type = "hvm"
    }
  }

  # Hibernation needs an encrypted EBS root large enough for RAM.
  launch_block_device_mappings {
    device_name           = "/dev/xvda"
    volume_size           = var.aws_root_gib
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  ssh_username                              = "admin"
  ssh_clear_authorized_keys                 = true
  associate_public_ip_address               = true
  temporary_security_group_source_public_ip = true
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  tags            = local.tags
  snapshot_tags   = local.tags
  run_tags        = merge(local.tags, { Name = "packer ${local.name}" })
  run_volume_tags = local.tags
}

build {
  name    = "ozwell-computer"
  sources = ["source.amazon-ebs.debian"]

  provisioner "shell" {
    inline = [
      "cloud-init status --wait >/dev/null || true",
      "mkdir -p ${local.stage}/files/vm",
    ]
  }

  # Inputs, staged as OZC_SRC: what the Dockerfile COPYs or bind-mounts.
  provisioner "file" {
    source      = "${local.repo}/.fpm"
    destination = "${local.stage}/.fpm"
  }
  provisioner "file" {
    source      = var.deb
    destination = "${local.stage}/${basename(var.deb)}"
  }
  provisioner "file" {
    source      = "${local.repo}/docker/firefox/policies.json"
    destination = "${local.stage}/files/firefox-policies.json"
  }
  provisioner "file" {
    source      = "${local.repo}/docker/sudoers.d/ozwell-computer"
    destination = "${local.stage}/files/sudoers"
  }
  provisioner "file" {
    source      = "${local.repo}/docker/ozwell-computer.sources"
    destination = "${local.stage}/files/ozwell-computer.sources"
  }
  provisioner "file" {
    source      = "${path.root}/files/vm/"
    destination = "${local.stage}/files/vm"
  }

  # Shared by every artifact.
  provisioner "shell" {
    execute_command  = "chmod +x {{ .Path }}; sudo {{ .Vars }} sh -eux {{ .Path }}"
    environment_vars = ["OZC_SRC=${local.stage}"]
    scripts = [
      "${path.root}/scripts/nodejs.sh",
      "${path.root}/scripts/deps.sh",
      "${path.root}/scripts/package.sh",
      "${path.root}/scripts/desktop.sh",
    ]
  }

  # VM images.
  provisioner "shell" {
    execute_command  = "chmod +x {{ .Path }}; sudo {{ .Vars }} sh -eux {{ .Path }}"
    environment_vars = ["OZC_SRC=${local.stage}", "OZC_SWAP_GIB=${var.swap_gib}"]
    scripts = [
      "${path.root}/scripts/vm/vm.sh",
      "${path.root}/scripts/vm/hibernate.sh",
      "${path.root}/scripts/vm/check.sh",
      "${path.root}/scripts/vm/cleanup.sh",
    ]
  }

  post-processor "manifest" {
    output     = "${path.root}/out/manifest.json"
    strip_path = true
    custom_data = {
      version = var.version
    }
  }
}
