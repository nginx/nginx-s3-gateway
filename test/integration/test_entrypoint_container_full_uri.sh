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
# announces it and an empty value counts as unset.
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

# The issue's shape: only a full URI and a plain token, at the ECS address an
# emulator can be given as a link-local IP.
assertValidationAnnounces "a full URI with a plain token" \
  "${full_uri_announcement}" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.2:4566/v2/credentials/example \
  -e AWS_CONTAINER_AUTHORIZATION_TOKEN=entrypoint-test-token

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

announceCase "Entrypoint validation must not announce EKS pod identity when static credentials are set"
if ! static_output=$(runInImage "${container_setup} && ${check_env}" \
  -e AWS_SIGS_VERSION=4 \
  -e AWS_ACCESS_KEY_ID=entrypoint-test-key \
  -e AWS_SECRET_ACCESS_KEY=entrypoint-test-secret \
  -e AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token); then
  failCase "FAIL: 00-check-for-required-env.sh rejected static credentials with a pod identity token file:" "${static_output}"
fi
if echo "${static_output}" | grep -qF "EKS pod identity"; then
  failCase "FAIL: static credentials with a pod identity token file announced EKS pod identity:" "${static_output}"
fi

echo "PASS: container credentials full URI startup checks"
