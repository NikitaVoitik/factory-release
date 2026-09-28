"""Offline contract checks. Run with python3 -m unittest discover -s tools -p 'test_ssm_worker_proof.py'.

Failure inventory: expired identity, wrong AMI, absent SSM egress, permissive SG,
duplicate launch, stale boot marker, failed SSM command, ambiguous ownership,
and residual root volume/ENI/object must not be reported as a successful proof.
"""

import unittest

from ssm_worker_proof import (
    assert_ami,
    assert_image,
    assert_network,
    assert_owned,
    assert_prepared,
    assert_security_group,
    assert_terminated_inventory,
)


class WorkerProofContracts(unittest.TestCase):
    def test_source_is_pinned_existing_ecr_digest_not_mutable_tag(self):
        detail = {
            "imageDigest": "sha256:" + "a" * 64,
            "imageSizeInBytes": 104055326,
            "imagePushedAt": "2026-09-28T18:04:20Z",
        }
        assert_image(detail, detail["imageDigest"])
        for bad in (
            {**detail, "imageDigest": "sha256:" + "b" * 64},
            {**detail, "imageSizeInBytes": 0},
        ):
            with self.assertRaises(ValueError):
                assert_image(bad, detail["imageDigest"])

    def test_prepared_requires_current_boot_source_dependencies_and_clean_attempt(self):
        marker = {
            "boot": "boot-new",
            "source": "commit-pinned",
            "dependencies": True,
            "attempt_empty": True,
            "runtime_import": True,
        }
        assert_prepared(marker, "boot-new", "commit-pinned")
        for key, wrong in (
            ("boot", "boot-old"),
            ("source", "commit-other"),
            ("dependencies", False),
            ("attempt_empty", False),
            ("runtime_import", False),
        ):
            with self.subTest(key=key), self.assertRaises(ValueError):
                assert_prepared({**marker, key: wrong}, "boot-new", "commit-pinned")

    def test_ami_is_pinned_al2023_x86_64_ebs(self):
        image = {
            "ImageId": "ami-123",
            "OwnerId": "137112412989",
            "Name": "al2023-ami-2026.09.01.0-kernel-6.12-x86_64",
            "Architecture": "x86_64",
            "RootDeviceType": "ebs",
            "State": "available",
        }
        assert_ami(image, "ami-123")
        for key, wrong in (("OwnerId", "000"), ("Architecture", "arm64"), ("State", "pending")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                assert_ami({**image, key: wrong}, "ami-123")

    def test_network_requires_explicit_internet_route_and_public_ip_for_https_ssm(self):
        subnet = {"VpcId": "vpc-1", "SubnetId": "subnet-1", "MapPublicIpOnLaunch": True}
        route = {"DestinationCidrBlock": "0.0.0.0/0", "GatewayId": "igw-1", "State": "active"}
        assert_network(subnet, "vpc-1", [route])
        for routes in ([], [{"DestinationCidrBlock": "0.0.0.0/0", "GatewayId": "nat-1"}]):
            with self.assertRaises(ValueError):
                assert_network(subnet, "vpc-1", routes)
        with self.assertRaises(ValueError):
            assert_network({**subnet, "MapPublicIpOnLaunch": False}, "vpc-1", [route])

    def test_security_group_denies_all_inbound_and_all_non_https_egress(self):
        sg = {
            "IpPermissions": [],
            "IpPermissionsEgress": [
                {
                    "IpProtocol": "tcp",
                    "FromPort": 443,
                    "ToPort": 443,
                    "IpRanges": [{"CidrIp": "0.0.0.0/0"}],
                }
            ],
        }
        assert_security_group(sg)
        for bad in (
            {**sg, "IpPermissions": [{"IpProtocol": "tcp", "FromPort": 22}]},
            {**sg, "IpPermissionsEgress": [{"IpProtocol": "-1"}]},
            {**sg, "IpPermissionsEgress": [{**sg["IpPermissionsEgress"][0], "Ipv6Ranges": [{"CidrIpv6": "::/0"}]}]},
        ):
            with self.assertRaises(ValueError):
                assert_security_group(bad)

    def test_ownership_and_inventory_fail_closed(self):
        owned = {"Tags": [{"Key": "ProofId", "Value": "proof-1"}]}
        assert_owned(owned, "proof-1")
        with self.assertRaises(ValueError):
            assert_owned({"Tags": []}, "proof-1")
        assert_terminated_inventory(
            [{"State": {"Name": "terminated"}, **owned}],
            [],
            [],
            "proof-1",
        )
        for instances, volumes, enis in (
            ([{"State": {"Name": "stopped"}, **owned}], [], []),
            ([{"State": {"Name": "terminated"}, **owned}], [{"VolumeId": "vol-1"}], []),
            ([{"State": {"Name": "terminated"}, **owned}], [], [{"NetworkInterfaceId": "eni-1"}]),
        ):
            with self.assertRaises(ValueError):
                assert_terminated_inventory(instances, volumes, enis, "proof-1")


if __name__ == "__main__":
    unittest.main()
