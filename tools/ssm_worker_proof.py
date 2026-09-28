#!/usr/bin/env python3
"""One-use, opt-in SSM stop/start proof. No real task or credential bootstrap.

Preflight is read-only. Uses an existing pinned private ECR image; no source
upload. Never rerun an execution after an uncertain launch: use the printed
ProofId and journal to recover manually.
"""

import argparse
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import uuid

SSM_POLICY = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
AMI_PARAMETER = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
IMAGE_REPOSITORY = "factory-coordinator"
IMAGE_DIGEST = "sha256:449485add6ff85511ad9364b7b5f50d3ea043d310545f94c9f619d39cac64a63"
WORK_SECONDS = 20 * 60
POLL_SECONDS = 5


def require(condition, message):
    if not condition:
        raise ValueError(message)


class NotPreparedYet(Exception):
    """SSM returned a valid but not-yet-ready probe outcome."""


def assert_owned(resource, proof_id):
    require(
        sum(tag.get("Key") == "ProofId" and tag.get("Value") == proof_id
            for tag in resource.get("Tags", [])) == 1,
        "Ownership ambiguous; do not delete",
    )


def assert_ami(image, pinned):
    require(
        image.get("ImageId") == pinned
        and image.get("OwnerId") == "137112412989"
        and image.get("Name", "").startswith("al2023-ami-")
        and image.get("Architecture") == "x86_64"
        and image.get("RootDeviceType") == "ebs"
        and image.get("State") == "available",
        "Pinned AMI is not an available Amazon Linux 2023 x86_64 EBS image",
    )


def assert_image(detail, digest):
    require(
        bool(re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
        and detail.get("imageDigest") == digest
        and detail.get("imageSizeInBytes", 0) > 0
        and bool(detail.get("imagePushedAt")),
        "Pinned existing ECR image not available",
    )


def assert_network(subnet, vpc, routes):
    require(
        subnet.get("VpcId") == vpc
        and subnet.get("MapPublicIpOnLaunch") is True
        and any(
            route.get("DestinationCidrBlock") == "0.0.0.0/0"
            and route.get("GatewayId", "").startswith("igw-")
            and route.get("State") == "active"
            for route in routes
        ),
        "Subnet lacks verified public-IPv4 HTTPS SSM egress via IGW",
    )


def assert_security_group(group):
    require(group.get("IpPermissions") == [], "Security group permits inbound traffic")
    egress = group.get("IpPermissionsEgress", [])
    require(
        len(egress) == 1
        and egress[0].get("IpProtocol") == "tcp"
        and egress[0].get("FromPort") == 443
        and egress[0].get("ToPort") == 443
        and egress[0].get("IpRanges") == [{"CidrIp": "0.0.0.0/0"}]
        and not egress[0].get("Ipv6Ranges")
        and not egress[0].get("PrefixListIds")
        and not egress[0].get("UserIdGroupPairs")
        and set(egress[0]) <= {"IpProtocol", "FromPort", "ToPort", "IpRanges",
                               "Ipv6Ranges", "PrefixListIds", "UserIdGroupPairs"},
        "Security group egress is not exactly IPv4 HTTPS",
    )


def assert_prepared(marker, boot, commit):
    require(
        marker.get("boot") == boot
        and marker.get("source") == commit
        and marker.get("dependencies") is True
        and marker.get("attempt_empty") is True
        and marker.get("runtime_import") is True,
        "Worker is SSM Online but not prepared on the current boot",
    )


def assert_terminated_inventory(instances, volumes, enis, proof_id):
    require(len(instances) == 1, "Instance ownership/termination inventory ambiguous")
    assert_owned(instances[0], proof_id)
    require(instances[0].get("State", {}).get("Name") == "terminated",
            "Proof worker not terminated")
    require(not volumes and not enis, "Proof root volume or ENI still exists")


class AWS:
    def __init__(self, region, profile):
        self.region = region
        self.profile = profile
        self.deadline = None

    def call(self, *args, timeout=30):
        if self.deadline is not None:
            remaining = self.deadline - time.monotonic()
            require(remaining > 0, "AWS stage deadline reached")
            timeout = min(timeout, max(0.1, remaining))
        env = {**os.environ, "AWS_PROFILE": self.profile, "AWS_PAGER": "",
               "AWS_MAX_ATTEMPTS": "1", "AWS_EC2_METADATA_DISABLED": "true"}
        try:
            result = subprocess.run(
                ["aws", *args, "--region", self.region, "--output", "json",
                 "--cli-connect-timeout", "5", "--cli-read-timeout", "15"],
                env=env, capture_output=True, timeout=timeout, check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f"AWS call failed or timed out: {args[0]} {args[1]}") from None
        if result.returncode:
            # Never print AWS stderr/stdout: SSM output can contain private data.
            raise RuntimeError(f"AWS call failed: {args[0]} {args[1]}")
        try:
            return json.loads(result.stdout) if result.stdout.strip() else {}
        except ValueError:
            raise RuntimeError(f"Invalid AWS response: {args[0]} {args[1]}") from None


def inventory_instance(aws, proof_id):
    reservations = aws.call("ec2", "describe-instances", "--filters",
                            f"Name=tag:ProofId,Values={proof_id}").get("Reservations", [])
    return [i for reservation in reservations for i in reservation["Instances"]]


def preflight(aws, pinned=None):
    identity = aws.call("sts", "get-caller-identity")
    require(identity.get("Account", "").isdigit(), "No verified AWS identity")
    resolved = aws.call("ssm", "get-parameter", "--name", AMI_PARAMETER)["Parameter"]["Value"]
    ami = pinned or resolved
    # Explicit pinned ID is checked for suitability even if the latest parameter changes.
    images = aws.call("ec2", "describe-images", "--image-ids", ami)["Images"]
    require(len(images) == 1, "AMI lookup ambiguous")
    assert_ami(images[0], ami)
    root_device = images[0].get("RootDeviceName")
    require(root_device in ("/dev/xvda", "/dev/sda1")
            and any(mapping.get("DeviceName") == root_device
                    for mapping in images[0].get("BlockDeviceMappings", [])),
            "Pinned AMI root device mapping ambiguous")
    vpcs = aws.call("ec2", "describe-vpcs", "--filters", "Name=isDefault,Values=true")["Vpcs"]
    require(len(vpcs) == 1, "Default VPC ambiguous")
    vpc = vpcs[0]["VpcId"]
    subnets = aws.call("ec2", "describe-subnets", "--filters",
                       f"Name=vpc-id,Values={vpc}",
                       "Name=map-public-ip-on-launch,Values=true")["Subnets"]
    require(bool(subnets), "No public IPv4 subnet for HTTPS egress")
    suitable = []
    for subnet in subnets:
        tables = aws.call("ec2", "describe-route-tables", "--filters",
                          f"Name=association.subnet-id,Values={subnet['SubnetId']}")["RouteTables"]
        if not tables:
            tables = aws.call("ec2", "describe-route-tables", "--filters",
                              f"Name=vpc-id,Values={vpc}", "Name=association.main,Values=true")["RouteTables"]
        if len(tables) != 1:
            continue
        try:
            assert_network(subnet, vpc, tables[0]["Routes"])
            suitable.append(subnet["SubnetId"])
        except ValueError:
            continue
    require(bool(suitable), "No subnet has verified default IGW route")
    images = aws.call("ecr", "describe-images", "--repository-name", IMAGE_REPOSITORY,
                      "--image-ids", f"imageDigest={IMAGE_DIGEST}")["imageDetails"]
    require(len(images) == 1, "Pinned ECR image inventory ambiguous")
    assert_image(images[0], IMAGE_DIGEST)
    return {"account": identity["Account"], "region": aws.region, "ami": ami,
            "ami_parameter": resolved, "root_device": root_device,
            "vpc": vpc, "subnet": sorted(suitable)[0],
            "image": f"{identity['Account']}.dkr.ecr.{aws.region}.amazonaws.com/"
                     f"{IMAGE_REPOSITORY}@{IMAGE_DIGEST}"}


def user_data(region, image):
    # Systemd runs the preparation on EVERY boot. The marker is removed first, so
    # a previous boot cannot masquerade as prepared if installation now fails.
    return f"""#!/bin/bash
set -euo pipefail
cat > /usr/local/sbin/factory-proof-prepare <<'SCRIPT'
#!/bin/bash
set -euo pipefail
rm -f /run/factory-proof-ready
mkdir -p /opt/factory-proof /var/lib/factory-proof/attempts
test -z "$(ls -A /var/lib/factory-proof/attempts)"
if ! command -v docker >/dev/null || ! command -v aws >/dev/null; then
  dnf install -y docker awscli-2
fi
systemctl enable --now docker
export DOCKER_CONFIG
DOCKER_CONFIG="$(mktemp -d)"
chmod 700 "$DOCKER_CONFIG"
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
aws ecr get-login-password --region {region} | docker login --username AWS --password-stdin {image.split("/")[0]} >/dev/null
docker pull {image} >/dev/null
test "$(docker image inspect --format '{{{{index .RepoDigests 0}}}}' {image})" = "{image}"
docker run --rm --network none --entrypoint node {image} -e 'import("./src/worker/product-software-workspace.ts").then(m => {{ if (typeof m.createProductSoftwareWorkspace !== "function") process.exit(1); }})'
test -z "$(ls -A /var/lib/factory-proof/attempts)"
printf '{{"boot":"%s","source":"{IMAGE_DIGEST}","dependencies":true,"attempt_empty":true,"runtime_import":true}}\\n' "$(cat /proc/sys/kernel/random/boot_id)" > /run/factory-proof-ready
SCRIPT
chmod 700 /usr/local/sbin/factory-proof-prepare
cat > /etc/systemd/system/factory-proof-prepare.service <<'UNIT'
[Unit]
Description=Prepare disposable factory worker proof on each boot
Wants=network-online.target
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/factory-proof-prepare
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now factory-proof-prepare.service
"""


class Proof:
    def __init__(self, aws, config, root):
        self.aws, self.config = aws, config
        self.id = f"factory-proof-{uuid.uuid4()}"
        self.name = self.id
        self.dir = root / ".factory-runs" / self.id
        self.dir.mkdir(parents=True, mode=0o700)
        self.journal = self.dir / "receipt.json"
        self.record = {"ProofId": self.id, "account": config["account"], "region": aws.region,
                       "instance": None, "root_volume": None, "eni": None,
                       "security_group": None, "commands": [], "stages": {},
                       "launch_attempted": False, "cleanup": "not-started",
                       "result": "not-proven", "source_image": config["image"]}
        self.save()

    def save(self):
        # No command output, private source, credentials, or user data in receipt.
        temporary = self.journal.with_suffix(".tmp")
        temporary.write_text(json.dumps(self.record, indent=2) + "\n")
        temporary.chmod(0o600)
        temporary.replace(self.journal)

    def tag(self, *resources):
        return json.dumps([{"ResourceType": resource, "Tags": [
            {"Key": "Name", "Value": self.id}, {"Key": "ProofId", "Value": self.id},
            {"Key": "Purpose", "Value": "disposable-ssm-stop-start"}]}
            for resource in resources])

    def iam_tags(self):
        return json.dumps([{"Key": "ProofId", "Value": self.id},
                           {"Key": "Purpose", "Value": "disposable-ssm-stop-start"}])

    def provision(self):
        a = self.aws.call
        self.record["role_create_attempted"] = True
        self.save()
        a("iam", "create-role", "--role-name", self.name, "--tags", self.iam_tags(),
          "--assume-role-policy-document", json.dumps({
              "Version": "2012-10-17", "Statement": [{"Effect": "Allow",
              "Principal": {"Service": "ec2.amazonaws.com"}, "Action": "sts:AssumeRole"}]}))
        self.record["role_create_confirmed"] = True
        self.save()
        self.record["policy_create_attempted"] = True
        self.save()
        policy = a("iam", "create-policy", "--policy-name", self.name, "--tags", self.iam_tags(),
                   "--policy-document", json.dumps({"Version": "2012-10-17", "Statement": [
                       {"Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*"},
                       {"Effect": "Allow", "Action": ["ecr:BatchGetImage",
                                                    "ecr:GetDownloadUrlForLayer"],
                        "Resource": f"arn:aws:ecr:{self.aws.region}:{self.config['account']}:"
                                    f"repository/{IMAGE_REPOSITORY}"}]}))
        policy_arn = policy["Policy"]["Arn"]
        self.record["policy_arn"] = policy_arn
        self.record["policy_create_confirmed"] = True
        self.save()
        a("iam", "attach-role-policy", "--role-name", self.name, "--policy-arn", SSM_POLICY)
        a("iam", "attach-role-policy", "--role-name", self.name, "--policy-arn", policy_arn)
        self.record["profile_create_attempted"] = True
        self.save()
        a("iam", "create-instance-profile", "--instance-profile-name", self.name,
          "--tags", self.iam_tags())
        self.record["profile_create_confirmed"] = True
        self.save()
        a("iam", "add-role-to-instance-profile", "--instance-profile-name", self.name,
          "--role-name", self.name)
        self.record["sg_create_attempted"] = True
        self.save()
        group = a("ec2", "create-security-group", "--group-name", self.name,
                  "--description", "Disposable SSM-only worker proof", "--vpc-id",
                  self.config["vpc"], "--tag-specifications", self.tag("security-group"))
        sg = group["GroupId"]
        self.record["security_group"] = sg
        self.save()
        actual = a("ec2", "describe-security-groups", "--group-ids", sg)["SecurityGroups"][0]
        assert_owned(actual, self.id)
        # EC2 creates a default allow-all egress; remove it BEFORE authorization/launch.
        require(actual["IpPermissions"] == [], "New group has inbound permissions")
        if actual["IpPermissionsEgress"]:
            a("ec2", "revoke-security-group-egress", "--group-id", sg,
              "--ip-permissions", json.dumps(actual["IpPermissionsEgress"]))
        a("ec2", "authorize-security-group-egress", "--group-id", sg,
          "--ip-permissions", json.dumps([{"IpProtocol": "tcp", "FromPort": 443,
                                           "ToPort": 443, "IpRanges": [{"CidrIp": "0.0.0.0/0"}]}]))
        actual = a("ec2", "describe-security-groups", "--group-ids", sg)["SecurityGroups"][0]
        assert_owned(actual, self.id)
        assert_security_group(actual)

    def launch(self):
        require(not self.record["launch_attempted"], "Launch already attempted; do not retry")
        a = self.aws.call
        self.record["launch_attempted"] = True
        self.save()  # Persist before the only run-instances call.
        start = time.monotonic()
        response = a("ec2", "run-instances", "--client-token", self.id, "--image-id",
                     self.config["ami"], "--instance-type", "t3.small", "--count", "1",
                     "--subnet-id", self.config["subnet"], "--security-group-ids",
                     self.record["security_group"], "--iam-instance-profile",
                     f"Name={self.name}", "--metadata-options",
                     "HttpTokens=required,HttpEndpoint=enabled,HttpPutResponseHopLimit=1",
                     "--instance-initiated-shutdown-behavior", "stop",
                     "--block-device-mappings", json.dumps([{"DeviceName": self.config["root_device"],
                         "Ebs": {"VolumeSize": 12, "VolumeType": "gp3", "Encrypted": True,
                                 "DeleteOnTermination": True}}]),
                     "--user-data", user_data(self.aws.region, self.config["image"]),
                     "--tag-specifications", self.tag("instance", "volume", "network-interface"))
        require(len(response.get("Instances", [])) == 1, "Launch response ambiguous")
        self.record["instance"] = response["Instances"][0]["InstanceId"]
        self.save()
        return start

    def wait(self, operation, check, seconds, work_deadline=None):
        deadline = min(time.monotonic() + seconds, work_deadline or float("inf"))
        while time.monotonic() < deadline:
            if check():
                return
            time.sleep(min(POLL_SECONDS, max(0, deadline - time.monotonic())))
        raise TimeoutError(f"Stage timed out: {operation}")

    def instance(self, missing_ok=False):
        instances = inventory_instance(self.aws, self.id)
        if not instances and missing_ok:
            return None
        require(len(instances) == 1, "Instance inventory ambiguous")
        instance = instances[0]
        assert_owned(instance, self.id)
        require(instance["InstanceId"] == self.record["instance"], "Unexpected tagged instance")
        return instance

    def online(self):
        nodes = self.aws.call("ssm", "describe-instance-information", "--filters",
                              f"Key=InstanceIds,Values={self.record['instance']}").get(
                                  "InstanceInformationList", [])
        return len(nodes) == 1 and nodes[0]["PingStatus"] == "Online"

    def command(self, deadline):
        # Every probe is a FRESH SSM Run Command, never an earlier invocation.
        instance = self.record["instance"]
        response = self.aws.call(
            "ssm", "send-command", "--document-name", "AWS-RunShellScript",
            "--instance-ids", instance, "--timeout-seconds", "40",
            "--parameters", json.dumps({"commands": [
                "test -f /run/factory-proof-ready && cat /proc/sys/kernel/random/boot_id && cat /run/factory-proof-ready"]}))
        command_id = response["Command"]["CommandId"]
        self.record["commands"].append(command_id)
        self.save()

        def completed():
            invocations = self.aws.call("ssm", "list-command-invocations",
                                        "--command-id", command_id).get("CommandInvocations", [])
            require(len(invocations) <= 1, "SSM command inventory ambiguous")
            return bool(invocations and invocations[0]["Status"] not in
                        ("Pending", "InProgress", "Delayed"))

        self.wait("fresh SSM Run Command", completed, 75, deadline)
        result = self.aws.call("ssm", "get-command-invocation", "--command-id",
                               command_id, "--instance-id", instance)
        if result["Status"] == "Failed":
            raise NotPreparedYet("Readiness marker not yet present")
        require(result["Status"] == "Success", "SSM probe did not succeed")
        lines = result["StandardOutputContent"].strip().splitlines()
        require(len(lines) == 2, "Unexpected readiness response")
        marker = json.loads(lines[1])
        assert_prepared(marker, lines[0], IMAGE_DIGEST)
        return lines[0]

    def ready(self, label, start, deadline):
        self.wait(f"{label} EC2 running",
                  lambda: (self.instance(missing_ok=True) or {}).get("State", {}).get("Name")
                  == "running", 240, deadline)
        self.wait(f"{label} SSM Online", self.online, 240, deadline)
        # Marker may not yet exist when SSM first comes online. Probe status is
        # not readiness; poll service state with fresh commands until deadline.
        boot = None
        def prepared():
            nonlocal boot
            try:
                boot = self.command(deadline)
                return True
            except NotPreparedYet:
                return False
        self.wait(f"{label} prepared readiness", prepared, 420, deadline)
        self.record["stages"][label] = {"seconds": round(time.monotonic() - start, 2),
                                        "boot_id": boot, "readiness": "prepared"}
        self.save()
        return boot

    def run(self):
        self.aws.deadline = time.monotonic() + WORK_SECONDS
        self.provision()
        cold_start = self.launch()
        deadline = self.aws.deadline
        cold_boot = self.ready("cold", cold_start, deadline)
        instance = self.instance()
        require(instance["ImageId"] == self.config["ami"]
                and instance["InstanceType"] == "t3.small"
                and instance["MetadataOptions"]["HttpTokens"] == "required"
                and instance["IamInstanceProfile"]["Arn"].endswith("/" + self.name)
                and instance["SubnetId"] == self.config["subnet"]
                and instance["SecurityGroups"] == [{"GroupId": self.record["security_group"],
                                                      "GroupName": self.name}],
                "Launched instance configuration mismatch")
        mapping = instance["BlockDeviceMappings"]
        require(len(mapping) == 1 and mapping[0]["Ebs"]["DeleteOnTermination"],
                "Root delete-on-terminate unverified")
        self.record["root_volume"] = mapping[0]["Ebs"]["VolumeId"]
        interfaces = instance["NetworkInterfaces"]
        require(len(interfaces) == 1, "Unexpected network interfaces")
        self.record["eni"] = interfaces[0]["NetworkInterfaceId"]
        self.save()
        volumes = self.aws.call("ec2", "describe-volumes", "--volume-ids",
                                self.record["root_volume"])["Volumes"]
        require(len(volumes) == 1 and volumes[0]["Size"] == 12
                and volumes[0]["VolumeType"] == "gp3" and volumes[0]["Encrypted"],
                "Root volume configuration mismatch")
        assert_owned(volumes[0], self.id)
        self.aws.call("ec2", "stop-instances", "--instance-ids", self.record["instance"])
        self.wait("stopped", lambda: self.instance()["State"]["Name"] == "stopped", 240, deadline)
        warm_start = time.monotonic()
        self.aws.call("ec2", "start-instances", "--instance-ids", self.record["instance"])
        warm_boot = self.ready("warm", warm_start, deadline)
        require(warm_boot != cold_boot, "Warm boot reused cold boot marker")
        require(self.instance()["BlockDeviceMappings"][0]["Ebs"]["VolumeId"]
                == self.record["root_volume"], "Warm boot did not reuse root volume")
        self.record["result"] = "prepared-cold-and-same-root-warm; no real job"
        self.save()

    def cleanup(self):
        self.record["cleanup"] = "in-progress"
        self.save()
        a = self.aws.call
        # The independent tag inventory catches an uncertain run-instances response.
        instances = inventory_instance(self.aws, self.id)
        require(len(instances) <= 1, "More than one tagged instance: manual recovery required")
        if instances:
            instance = instances[0]
            assert_owned(instance, self.id)
            require(not self.record["instance"] or instance["InstanceId"] == self.record["instance"],
                    "Instance identity changed")
            self.record["instance"] = instance["InstanceId"]
            mappings = instance.get("BlockDeviceMappings", [])
            if mappings:
                require(len(mappings) == 1, "Root mappings ambiguous")
                root = mappings[0]["Ebs"]["VolumeId"]
                require(not self.record["root_volume"] or root == self.record["root_volume"],
                        "Root volume identity changed")
                self.record["root_volume"] = root
            enis = instance.get("NetworkInterfaces", [])
            if enis:
                require(len(enis) == 1, "ENI identity ambiguous")
                eni = enis[0]["NetworkInterfaceId"]
                require(not self.record["eni"] or eni == self.record["eni"], "ENI identity changed")
                self.record["eni"] = eni
            self.save()
            require(self.record["root_volume"] and self.record["eni"],
                    "Root/ENI identity missing: manual ownership observation required")
            if instance["State"]["Name"] != "terminated":
                a("ec2", "terminate-instances", "--instance-ids", self.record["instance"])
            self.wait("termination and deleted root/ENI", self.deleted_instance, 420)
        elif self.record["launch_attempted"]:
            raise ValueError("Launch attempted but no tagged instance found: ownership ambiguous")
        # Only after instance/root/ENI inventory is clean may security/IAM be removed.
        groups = a("ec2", "describe-security-groups", "--filters",
                   f"Name=tag:ProofId,Values={self.id}")["SecurityGroups"]
        require(len(groups) <= 1, "SG inventory ambiguous")
        require(bool(groups) or not self.record.get("sg_create_attempted")
                or bool(self.record.get("security_group")),
                "SG creation response missing: ownership ambiguous")
        if groups:
            assert_owned(groups[0], self.id)
            require(not self.record["security_group"]
                    or groups[0]["GroupId"] == self.record["security_group"], "SG identity changed")
            a("ec2", "delete-security-group", "--group-id", groups[0]["GroupId"])
        self.delete_iam()
        self.inventory()
        self.record["cleanup"] = "verified"
        self.save()

    def deleted_instance(self):
        instances = inventory_instance(self.aws, self.id)
        if len(instances) != 1:
            return False
        volumes = self.aws.call("ec2", "describe-volumes", "--filters",
                                f"Name=volume-id,Values={self.record['root_volume']}")["Volumes"]
        enis = self.aws.call("ec2", "describe-network-interfaces", "--filters",
                             f"Name=network-interface-id,Values={self.record['eni']}")["NetworkInterfaces"]
        try:
            assert_terminated_inventory(instances, volumes, enis, self.id)
            return True
        except ValueError:
            return False

    def delete_iam(self):
        a = self.aws.call
        profiles = a("iam", "list-instance-profiles", "--path-prefix", "/")["InstanceProfiles"]
        named = [p for p in profiles if p["InstanceProfileName"] == self.name]
        require(len(named) <= 1, "Profile inventory ambiguous")
        require(bool(named) or not self.record.get("profile_create_attempted")
                or self.record.get("profile_create_confirmed"),
                "Profile creation response missing: ownership ambiguous")
        if named:
            tags = a("iam", "list-instance-profile-tags", "--instance-profile-name",
                     self.name)["Tags"]
            assert_owned({"Tags": tags}, self.id)
            require([r["RoleName"] for r in named[0]["Roles"]] in ([], [self.name]),
                    "Profile contains foreign role")
            if named[0]["Roles"]:
                a("iam", "remove-role-from-instance-profile", "--instance-profile-name",
                  self.name, "--role-name", self.name)
            a("iam", "delete-instance-profile", "--instance-profile-name", self.name)
        roles = a("iam", "list-roles", "--path-prefix", "/")["Roles"]
        named = [r for r in roles if r["RoleName"] == self.name]
        require(len(named) <= 1, "Role inventory ambiguous")
        require(bool(named) or not self.record.get("role_create_attempted")
                or self.record.get("role_create_confirmed"),
                "Role creation response missing: ownership ambiguous")
        if named:
            tags = a("iam", "list-role-tags", "--role-name", self.name)["Tags"]
            assert_owned({"Tags": tags}, self.id)
            policies = a("iam", "list-attached-role-policies", "--role-name",
                         self.name)["AttachedPolicies"]
            expected = {SSM_POLICY, f"arn:aws:iam::{self.config['account']}:policy/{self.name}"}
            require({p["PolicyArn"] for p in policies} <= expected, "Foreign role policy attached")
            for policy in policies:
                a("iam", "detach-role-policy", "--role-name", self.name,
                  "--policy-arn", policy["PolicyArn"])
            require(not a("iam", "list-role-policies", "--role-name", self.name)["PolicyNames"],
                    "Foreign inline policy attached")
            a("iam", "delete-role", "--role-name", self.name)
        policies = a("iam", "list-policies", "--scope", "Local")["Policies"]
        named = [p for p in policies if p["PolicyName"] == self.name]
        require(len(named) <= 1, "Policy inventory ambiguous")
        require(bool(named) or not self.record.get("policy_create_attempted")
                or self.record.get("policy_create_confirmed"),
                "Policy creation response missing: ownership ambiguous")
        if named:
            tags = a("iam", "list-policy-tags", "--policy-arn", named[0]["Arn"])["Tags"]
            assert_owned({"Tags": tags}, self.id)
            require(named[0]["AttachmentCount"] == 0
                    and named[0]["Arn"] == f"arn:aws:iam::{self.config['account']}:policy/{self.name}",
                    "Policy identity or attachments ambiguous")
            a("iam", "delete-policy", "--policy-arn", named[0]["Arn"])

    def inventory(self):
        a = self.aws.call
        instances = inventory_instance(self.aws, self.id)
        if self.record["launch_attempted"]:
            require(self.deleted_instance(), "Instance/root/ENI inventory not clean")
        else:
            require(not instances, "Unexpected instance")
        require(not a("ec2", "describe-security-groups", "--filters",
                      f"Name=tag:ProofId,Values={self.id}")["SecurityGroups"],
                "Security group remains")
        require(not [p for p in a("iam", "list-instance-profiles")["InstanceProfiles"]
                     if p["InstanceProfileName"] == self.name], "Profile remains")
        require(not [r for r in a("iam", "list-roles")["Roles"]
                     if r["RoleName"] == self.name], "Role remains")
        require(not [p for p in a("iam", "list-policies", "--scope", "Local")["Policies"]
                     if p["PolicyName"] == self.name], "Policy remains")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", default="product")
    parser.add_argument("--region", required=True)
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--pinned-ami", help="AMI from the reviewed read-only manifest")
    parser.add_argument("--expected-account", help="STS account from reviewed manifest")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    aws = AWS(args.region, args.profile)
    config = preflight(aws, args.pinned_ami)
    manifest = {**config, "work_deadline_seconds": WORK_SECONDS,
                "instance_type": "t3.small", "root": "encrypted gp3 12 GiB delete-on-terminate",
                "cost": "exposure until verified cleanup, not a guaranteed cap"}
    if not args.execute:
        print(json.dumps(manifest, indent=2))
        return
    require(os.environ.get("FACTORY_SSM_WORKER_PROOF") == "1",
            "Execution requires explicit proof opt-in")
    require(args.pinned_ami == config["ami"] and args.expected_account == config["account"],
            "Execution requires reviewed AMI and account pins")
    # Permanent exclusive local reservation: this harness cannot silently start
    # a second proof after success, failure, or an interrupted launch response.
    reservation = root / ".factory-runs" / "ssm-worker-proof-once"
    reservation.parent.mkdir(parents=True, exist_ok=True)
    with reservation.open("x") as once:
        os.fchmod(once.fileno(), 0o600)
        once.write("reserved; do not rerun\n")
    proof = Proof(aws, config, root)
    reservation.write_text(f"{proof.id}\n")
    print(f"RECOVERY ProofId={proof.id} receipt={proof.journal}", flush=True)
    def interrupted(_signal, _frame):
        raise InterruptedError("Proof interrupted; cleanup required")

    previous_int = signal.signal(signal.SIGINT, interrupted)
    previous_term = signal.signal(signal.SIGTERM, interrupted)
    failure = None
    try:
        proof.run()
    except BaseException as error:
        failure = type(error).__name__ + ": " + str(error)
        proof.record["error"] = failure
        proof.save()
    # A second interruption must not skip cleanup; external SIGKILL/power loss
    # still requires manual recovery from the durable ProofId journal.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    aws.deadline = time.monotonic() + 10 * 60
    try:
        proof.cleanup()
    except Exception as error:
        proof.record["cleanup"] = "AMBIGUOUS - STOP; notify parent with ProofId immediately"
        proof.record["cleanup_error"] = type(error).__name__ + ": " + str(error)
        proof.save()
        print(f"RECOVERY REQUIRED ProofId={proof.id} receipt={proof.journal}", file=sys.stderr)
        raise SystemExit(2) from None
    finally:
        signal.signal(signal.SIGINT, previous_int)
        signal.signal(signal.SIGTERM, previous_term)
    print(f"receipt={proof.journal} result={proof.record['result']} cleanup=verified")
    if failure:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
