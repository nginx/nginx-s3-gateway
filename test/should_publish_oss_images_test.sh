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

# Self-test for test/should_publish_oss_images.sh. Exercises the event-type
# check, the registry label lookup across both GHCR and Docker Hub (including
# mismatched registries, tags, architectures, missing labels, and inspect
# errors via a mock docker binary), the commit reachability and ancestry
# guards, the replaced-pending-run scenario, rename handling, and the
# build-input path filter in a scratch git repository.

set -o errexit
set -o pipefail
set -o nounset

if ! command -v git > /dev/null 2>&1; then
  echo "git is not installed - skipping should_publish_oss_images.sh self-test"
  exit 0
fi

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script_under_test="${repo_dir}/test/should_publish_oss_images.sh"

sandbox="$(mktemp -d)"
trap 'rm -rf "${sandbox}"' EXIT

assertDecision() {
  local description="$1"
  local expected="$2"
  shift 2

  echo "  case: ${description}"
  local actual
  actual="$("$@")"
  if [ "${actual}" != "${expected}" ]; then
    >&2 echo "FAIL: ${description}: expected '${expected}', got '${actual}'"
    exit 2
  fi
}

# Create a scratch git repository with commits touching distinct paths.
git_repo="${sandbox}/repo"
mkdir -p "${git_repo}"
cd "${git_repo}"
git init -q
git config user.name "Test"
git config user.email "test@example.com"

commitFile() {
  local path="$1"
  local content="$2"
  mkdir -p "$(dirname "${path}")"
  printf '%s\n' "${content}" > "${path}"
  git add "${path}"
  git commit -q -m "touch ${path}"
  git rev-parse HEAD
}

sha_base="$(commitFile "README.md" "init")"
sha_examples="$(commitFile "examples/modsecurity/Dockerfile.oss" "FROM x")"
sha_dependabot="$(commitFile ".github/dependabot.yml" "version: 2")"
sha_docs="$(commitFile "docs/development.md" "docs")"
sha_npm="$(commitFile "package-lock.json" "{}")"
sha_common="$(commitFile "common/etc/nginx/include/s3gateway.js" "// identical content for rename test")"
sha_examples_after_common="$(commitFile "examples/gzip-compression/Dockerfile.oss" "FROM y")"
sha_oss="$(commitFile "oss/etc/nginx/nginx.conf" "worker_processes auto;")"
sha_dockerfile_oss="$(commitFile "Dockerfile.oss" "FROM nginx:1.31.10")"
sha_dockerfile_unpriv="$(commitFile "Dockerfile.unprivileged" "FROM nginx-s3-gateway")"
sha_dockerfile_njs="$(commitFile "Dockerfile.latest-njs" "FROM nginx-s3-gateway")"
sha_dockerignore="$(commitFile ".dockerignore" "test")"
sha_workflow="$(commitFile ".github/workflows/s3-gateway.yml" "name: CI")"
sha_other_workflow="$(commitFile ".github/workflows/release.yml" "name: Release")"

# Move a file from common/ into docs/ with identical contents so git's default
# rename detector classifies it as a 100% rename to docs/moved.js.
git mv "common/etc/nginx/include/s3gateway.js" "docs/moved.js"
git commit -q -m "move common file to docs"
sha_renamed_out_of_common="$(git rev-parse HEAD)"

# 1. Non-push events always publish.
assertDecision "schedule event publishes unconditionally" "true" \
  "${script_under_test}" schedule "${sha_examples}" "ghcr.io/example/repo"
assertDecision "workflow_dispatch event publishes unconditionally" "true" \
  "${script_under_test}" workflow_dispatch "${sha_examples}" "ghcr.io/example/repo"

# 2. Input validation guards.
assertDecision "invalid target_sha fails safe to publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_base}" "${script_under_test}" push "not-a-sha" ""
assertDecision "missing image_repo without override fails safe to publish" "true" \
  "${script_under_test}" push "${sha_examples}"
assertDecision "empty image_repo argument fails safe to publish" "true" \
  "${script_under_test}" push "${sha_examples}" ""

# 3. Non-image changes do not publish.
assertDecision "examples-only change skips publish" "false" \
  env PUBLISHED_SHA_OVERRIDE="${sha_base}" "${script_under_test}" push "${sha_examples}" ""
assertDecision "examples + dependabot + docs + npm changes skip publish" "false" \
  env PUBLISHED_SHA_OVERRIDE="${sha_base}" "${script_under_test}" push "${sha_npm}" ""
assertDecision "unrelated workflow change skips publish" "false" \
  env PUBLISHED_SHA_OVERRIDE="${sha_workflow}" "${script_under_test}" push "${sha_other_workflow}" ""
assertDecision "identical published and target SHA skips publish" "false" \
  env PUBLISHED_SHA_OVERRIDE="${sha_npm}" "${script_under_test}" push "${sha_npm}" ""

# 4. Every image build input triggers publish.
assertDecision "nested common/ change triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_npm}" "${script_under_test}" push "${sha_common}" ""
assertDecision "nested oss/ change triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_examples_after_common}" "${script_under_test}" push "${sha_oss}" ""
assertDecision "Dockerfile.oss change triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_oss}" "${script_under_test}" push "${sha_dockerfile_oss}" ""
assertDecision "Dockerfile.unprivileged change triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_dockerfile_oss}" "${script_under_test}" push "${sha_dockerfile_unpriv}" ""
assertDecision "Dockerfile.latest-njs change triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_dockerfile_unpriv}" "${script_under_test}" push "${sha_dockerfile_njs}" ""
assertDecision ".dockerignore change triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_dockerfile_njs}" "${script_under_test}" push "${sha_dockerignore}" ""
assertDecision "s3-gateway.yml workflow change triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_dockerignore}" "${script_under_test}" push "${sha_workflow}" ""
assertDecision "file renamed out of common/ into docs/ triggers publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_other_workflow}" "${script_under_test}" push "${sha_renamed_out_of_common}" ""

# 5. Replaced pending run and ancestry guards.
assertDecision "replaced pending run with earlier common/ fix still publishes" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_npm}" "${script_under_test}" push "${sha_examples_after_common}" ""
assertDecision "non-ancestor published_sha (rewound target) fails safe to publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="${sha_npm}" "${script_under_test}" push "${sha_base}" ""
assertDecision "unreachable commit SHA fails safe to publish" "true" \
  env PUBLISHED_SHA_OVERRIDE="deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" \
    "${script_under_test}" push "${sha_npm}" ""

# 6. Registry inspection via mock docker CLI across GHCR and Docker Hub.
mock_docker="${sandbox}/mock-docker"
cat > "${mock_docker}" << 'EOF'
#!/usr/bin/env bash
if [ "${MOCK_FAIL:-0}" = "1" ]; then
  exit 1
fi
ref="$4"
case "${ref}" in
  ghcr.io/*:latest)            echo "${MOCK_GHCR_LATEST_AMD64:-}|${MOCK_GHCR_LATEST_ARM64:-}" ;;
  ghcr.io/*:unprivileged-oss)  echo "${MOCK_GHCR_UNPRIV_AMD64:-}|${MOCK_GHCR_UNPRIV_ARM64:-}" ;;
  ghcr.io/*:latest-njs-oss)    echo "${MOCK_GHCR_NJS_AMD64:-}|${MOCK_GHCR_NJS_ARM64:-}" ;;
  nginx/*:latest)              echo "${MOCK_DH_LATEST_AMD64:-}|${MOCK_DH_LATEST_ARM64:-}" ;;
  nginx/*:unprivileged-oss)    echo "${MOCK_DH_UNPRIV_AMD64:-}|${MOCK_DH_UNPRIV_ARM64:-}" ;;
  nginx/*:latest-njs-oss)      echo "${MOCK_DH_NJS_AMD64:-}|${MOCK_DH_NJS_ARM64:-}" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "${mock_docker}"

assertDecision "all tags and architectures across GHCR and Docker Hub match -> uses published_sha" "false" \
  env DOCKER="${mock_docker}" \
    MOCK_GHCR_LATEST_AMD64="${sha_base}" MOCK_GHCR_LATEST_ARM64="${sha_base}" \
    MOCK_GHCR_UNPRIV_AMD64="${sha_base}" MOCK_GHCR_UNPRIV_ARM64="${sha_base}" \
    MOCK_GHCR_NJS_AMD64="${sha_base}" MOCK_GHCR_NJS_ARM64="${sha_base}" \
    MOCK_DH_LATEST_AMD64="${sha_base}" MOCK_DH_LATEST_ARM64="${sha_base}" \
    MOCK_DH_UNPRIV_AMD64="${sha_base}" MOCK_DH_UNPRIV_ARM64="${sha_base}" \
    MOCK_DH_NJS_AMD64="${sha_base}" MOCK_DH_NJS_ARM64="${sha_base}" \
    "${script_under_test}" push "${sha_npm}" "ghcr.io/example/repo" "nginx/nginx-s3-gateway"

assertDecision "Docker Hub lagging behind GHCR fails safe to publish" "true" \
  env DOCKER="${mock_docker}" \
    MOCK_GHCR_LATEST_AMD64="${sha_npm}" MOCK_GHCR_LATEST_ARM64="${sha_npm}" \
    MOCK_GHCR_UNPRIV_AMD64="${sha_npm}" MOCK_GHCR_UNPRIV_ARM64="${sha_npm}" \
    MOCK_GHCR_NJS_AMD64="${sha_npm}" MOCK_GHCR_NJS_ARM64="${sha_npm}" \
    MOCK_DH_LATEST_AMD64="${sha_base}" MOCK_DH_LATEST_ARM64="${sha_base}" \
    MOCK_DH_UNPRIV_AMD64="${sha_npm}" MOCK_DH_UNPRIV_ARM64="${sha_npm}" \
    MOCK_DH_NJS_AMD64="${sha_npm}" MOCK_DH_NJS_ARM64="${sha_npm}" \
    "${script_under_test}" push "${sha_npm}" "ghcr.io/example/repo" "nginx/nginx-s3-gateway"

assertDecision "mismatched tag revision fails safe to publish" "true" \
  env DOCKER="${mock_docker}" \
    MOCK_GHCR_LATEST_AMD64="${sha_examples}" MOCK_GHCR_LATEST_ARM64="${sha_examples}" \
    MOCK_GHCR_UNPRIV_AMD64="${sha_base}" MOCK_GHCR_UNPRIV_ARM64="${sha_base}" \
    MOCK_GHCR_NJS_AMD64="${sha_examples}" MOCK_GHCR_NJS_ARM64="${sha_examples}" \
    MOCK_DH_LATEST_AMD64="${sha_examples}" MOCK_DH_LATEST_ARM64="${sha_examples}" \
    MOCK_DH_UNPRIV_AMD64="${sha_examples}" MOCK_DH_UNPRIV_ARM64="${sha_examples}" \
    MOCK_DH_NJS_AMD64="${sha_examples}" MOCK_DH_NJS_ARM64="${sha_examples}" \
    "${script_under_test}" push "${sha_npm}" "ghcr.io/example/repo" "nginx/nginx-s3-gateway"

assertDecision "mismatched architecture revision fails safe to publish" "true" \
  env DOCKER="${mock_docker}" \
    MOCK_GHCR_LATEST_AMD64="${sha_base}" MOCK_GHCR_LATEST_ARM64="${sha_examples}" \
    MOCK_GHCR_UNPRIV_AMD64="${sha_base}" MOCK_GHCR_UNPRIV_ARM64="${sha_base}" \
    MOCK_GHCR_NJS_AMD64="${sha_base}" MOCK_GHCR_NJS_ARM64="${sha_base}" \
    MOCK_DH_LATEST_AMD64="${sha_base}" MOCK_DH_LATEST_ARM64="${sha_base}" \
    MOCK_DH_UNPRIV_AMD64="${sha_base}" MOCK_DH_UNPRIV_ARM64="${sha_base}" \
    MOCK_DH_NJS_AMD64="${sha_base}" MOCK_DH_NJS_ARM64="${sha_base}" \
    "${script_under_test}" push "${sha_npm}" "ghcr.io/example/repo" "nginx/nginx-s3-gateway"

assertDecision "missing label fails safe to publish" "true" \
  env DOCKER="${mock_docker}" \
    "${script_under_test}" push "${sha_npm}" "ghcr.io/example/repo" "nginx/nginx-s3-gateway"

assertDecision "docker buildx imagetools inspect error fails safe to publish" "true" \
  env DOCKER="${mock_docker}" MOCK_FAIL=1 \
    "${script_under_test}" push "${sha_npm}" "ghcr.io/example/repo" "nginx/nginx-s3-gateway"

echo "PASS: should_publish_oss_images.sh self-test passed"
