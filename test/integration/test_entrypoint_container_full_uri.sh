#!/usr/bin/env bash

#
#  Copyright 2026 F5, Inc.
#
#  Licensed under the Apache License, Version 2.0 (the "License");
#  you may not use this file except in compliance with the License.
#  You may obtain a copy of the License at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  Unless required by applicable law or agreed to in writing, software
#  distributed under the License is distributed on an "AS IS" BASIS,
#  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
#  See the License for the specific language governing permissions and
#  limitations under the License.
#

# Tests for the startup checks on AWS_CONTAINER_CREDENTIALS_FULL_URI, the
# full-URI form of the container credential provider: the credential ladder
# announces it, an empty value counts as unset, and a plain-http URL must name
# a loopback or ECS/EKS credential address unless
# CONTAINER_CREDENTIALS_ALLOW_ANY_HOST is true, as in the AWS SDKs.
# See https://docs.aws.amazon.com/sdkref/latest/guide/feature-container-credentials.html
#
# These only need the image, not the compose environment. Every container runs
# with --network none so that the IMDS probe in the credential ladder always
# fails and cannot satisfy the credential requirement.

set -o errexit   # abort on nonzero exit status
set -o pipefail  # don't hide errors within pipes

docker_cmd=$1

set -o nounset   # abort on unbound variable

# The shared runInImage and assertion helpers; also validates ${docker_cmd}.
. "$(dirname "${BASH_SOURCE[0]}")/entrypoint_test_lib.sh" "${docker_cmd}"

test_role_arn="arn:aws:iam::000000000000:role/entrypoint-test"
full_uri_announcement="Using container credentials from AWS_CONTAINER_CREDENTIALS_FULL_URI"
host_error="is not allowed over http"
emulator_uri="http://172.18.0.2:4566/v2/credentials/example"

for uri in \
    "http://169.254.170.2/v2/credentials/example" \
    "http://169.254.170.23/v1/credentials" \
    "http://[fd00:ec2::23]/v1/credentials" \
    "http://127.0.0.1:8080/creds" \
    "http://[::1]:8080/creds" \
    "HTTP://[FD00:EC2::23]/v1/credentials" \
    "http://localhost:2016/2016-11-01/credentialprovider/" \
    "http://127.0.0.1:65535/creds" \
    "https://creds.example.com/v1/credentials"; do
  assertValidationAnnounces "a full URI of ${uri}" "${full_uri_announcement}" \
    -e AWS_SIGS_VERSION=4 \
    -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${uri}" \
    -e AWS_CONTAINER_AUTHORIZATION_TOKEN=entrypoint-test-token
done

for uri in \
    "${emulator_uri}" \
    "http://creds.internal/v1/credentials" \
    "http://localhost.example.com/creds" \
    "http://127.0.0.999/creds"; do
  assertValidationRejects "a plain-http full URI of ${uri}" "${host_error}" \
    -e AWS_SIGS_VERSION=4 \
    -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${uri}"
done

# NGINX ends the host only at ':', '/' or '?', so a '#' after an allowed
# address would make it look up a DNS name under example.com. These, userinfo
# before the host, a bracketed IPv4 address (ngx.fetch refuses it) and
# non-ASCII characters fail the URI pattern, with or without the opt-out.
for uri in \
    "http://[127.0.0.1]:8080/creds" \
    "https://[:]/creds" \
    "http://[::1]?x=1" \
    "http://[::1]:8080?x=1" \
    $'http://127.0.0.1/creds\xe2\x80\xa8' \
    "ftp://127.0.0.1/creds" \
    "http://127.0.0.1#.example.com/creds" \
    "http://169.254.170.2#.example.com:80/creds" \
    "http://169.254.170.2@evil.example.com/creds" \
    "http://127.0.0.1:0/creds" \
    "http://127.0.0.1:65536/creds" \
    "http://127.0.0.1:99999/creds"; do
  assertValidationRejects "a malformed full URI of ${uri}" \
    "AWS_CONTAINER_CREDENTIALS_FULL_URI must be an http or https URL" \
    -e AWS_SIGS_VERSION=4 \
    -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${uri}"
done

assertValidationRejects "a malformed full URI with CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true" \
  "AWS_CONTAINER_CREDENTIALS_FULL_URI must be an http or https URL" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="http://172.18.0.2#.example.com/creds" \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertValidationAnnounces "an emulator full URI with CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true" \
  "WARNING: CONTAINER_CREDENTIALS_ALLOW_ANY_HOST is true" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${emulator_uri}" \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

# Compose service names may contain '_'.
assertValidationAnnounces "an emulator service name with an underscore and CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true" \
  "WARNING: CONTAINER_CREDENTIALS_ALLOW_ANY_HOST is true - fetching container credentials from local_emulator" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://local_emulator:4566/v2/credentials/example \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

# The warning names a host the check would have refused; an allowed host
# needs no opt-out, so it gets no warning.
assertValidationAcceptsWithout "an allowed host with CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true, without a warning" \
  "WARNING: CONTAINER_CREDENTIALS_ALLOW_ANY_HOST" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertValidationRejects "an emulator full URI with CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=false" \
  "${host_error}" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${emulator_uri}" \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=false

# The host check applies only when njs will use the full URI: the ECS relative
# URI wins over it, so a full URI alongside one must not fail startup.
assertValidationAnnounces "a disallowed full URI alongside an ECS relative URI" \
  "Running inside an ECS task, using container credentials" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/credentials \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${emulator_uri}"

# Without static credentials njs ignores a stray role ARN and serves via the
# full URI, as it does for EKS pod identity, so the stray-ARN fail-fast must
# NOT fire.
assertValidationAnnounces "a stray role ARN with a full URI without static credentials" \
  "${full_uri_announcement}" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e AWS_ROLE_ARN="${test_role_arn}"

# A set-but-empty full URI (a bare compose pass-through key) counts as unset,
# matching njs, so it must neither announce the full-URI mode nor exempt a
# stray role ARN from the fail-fast.
assertValidationRejects "a stray role ARN with an empty full URI" \
  "Required AWS_ACCESS_KEY_ID (or AWS_ACCESS_KEY_ID_FILE) environment variable missing" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI= \
  -e AWS_ROLE_ARN="${test_role_arn}"

assertValidationAnnounces "a full URI with an empty token file variable" \
  "${full_uri_announcement}" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=

assertValidationRejects "a stray role ARN with a full URI and an empty web identity token file" \
  "Required AWS_ACCESS_KEY_ID (or AWS_ACCESS_KEY_ID_FILE) environment variable missing" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e AWS_WEB_IDENTITY_TOKEN_FILE= \
  -e AWS_ROLE_ARN="${test_role_arn}"

# The full-URI mode must be announced ahead of the session-token branch (and
# the IMDS probe after it), which would otherwise name a provider njs does
# not use.
assertValidationAnnounces "a full URI alongside a session token without static credentials" \
  "${full_uri_announcement}" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e AWS_SESSION_TOKEN=entrypoint-test-session-token

# EKS Pod Identity sets the full URI alongside its token file.
assertValidationAnnounces "a full URI with a pod identity token file" \
  "Running inside EKS with EKS pod identity" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token

assertValidationAnnounces "a token file with a full URI that is not the EKS agent" \
  "${full_uri_announcement}" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=https://credentials.example.com/v1 \
  -e AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/var/run/secrets/token

assertValidationAnnounces "a pod identity token file without a full URI alongside a session token" \
  "Running inside EKS with EKS pod identity" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token \
  -e AWS_SESSION_TOKEN=entrypoint-test-session-token

# Deprecated credential names must fail even when a container credentials
# branch of the ladder matches first.
assertValidationRejects "a deprecated S3_ACCESS_KEY_ID alongside a full URI" \
  "Deprecated the S3_ACCESS_KEY_ID" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e S3_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE

assertValidationRejects "a deprecated S3_ACCESS_KEY_ID inside an ECS task" \
  "Deprecated the S3_ACCESS_KEY_ID" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/credentials \
  -e S3_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE

assertValidationRejects "a deprecated S3_SECRET_KEY inside an ECS task" \
  "Deprecated the S3_SECRET_KEY" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/credentials \
  -e S3_SECRET_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY

assertValidationRejects "AWS_SECRET_KEY with a full URI" \
  "AWS_SECRET_KEY is not a valid setting" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials \
  -e AWS_SECRET_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY

# The settings banner reports the opt-out as in effect only when the full URI
# is the credential source and is a plain-http URI to a host the check would
# refuse.
assertBannerContains "the opt-out in effect for a plain-http full URI" \
  "Container Credentials From Any Host: enabled" \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${emulator_uri}" \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out in effect for a DNS name that starts with 127." \
  "Container Credentials From Any Host: enabled" \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://127.0.0.1.example.com/creds \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out set with a 127.0.0.0/8 address" \
  "Container Credentials From Any Host: set, not in effect" \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://127.0.0.2:8080/creds \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out set with an IPv6 allowed address" \
  "Container Credentials From Any Host: set, not in effect" \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://[fd00:ec2::23]/v1/credentials \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out set without a plain-http full URI" \
  "Container Credentials From Any Host: set, not in effect" \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=https://creds.example.com/v1/credentials \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out set with an allowed plain-http host" \
  "Container Credentials From Any Host: set, not in effect" \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://localhost:2016/2016-11-01/credentialprovider/ \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out set while an ECS relative URI wins" \
  "Container Credentials From Any Host: set, not in effect" \
  -e AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/credentials \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${emulator_uri}" \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out set while static credentials win" \
  "Container Credentials From Any Host: set, not in effect" \
  -e AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE \
  -e AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${emulator_uri}" \
  -e CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true

assertBannerContains "the opt-out off by default" \
  "Container Credentials From Any Host: disabled" \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI="${emulator_uri}"

echo "PASS: container credentials full URI startup checks"
